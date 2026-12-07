import { randomUUID } from "node:crypto";
import type { OAuthCredentials } from "@mastra/code-sdk/auth/types";
import type { ModelOAuthBegin } from "@rakazo/contracts";
import { runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { SignInSteps } from "../../providers/model/model-providers.js";
import { providerSignIn } from "../../providers/model/model-providers.js";
import type {
  SignInActor,
  SignInMeasure,
  SignInPending,
  SignInPersist,
  SignInStatus,
} from "./sign-in-session.js";
import {
  ModelSignInError,
  SIGN_IN_FAILED,
  SIGN_IN_NOT_FOUND,
  SIGN_IN_SAVE_FAILED,
  SIGN_IN_TTL_SECONDS,
} from "./sign-in-session.js";

// hand-rolled: HR-120 UNAPPROVED (awaiting owner approval)

type Session<T> = SignInPending & {
  spaceId: string;
  steps: SignInSteps;
  /** What code-sdk's next step needs: the device code's poll state, or Claude's verifier. */
  pending: unknown;
  nextPollAt: number;
  persist: SignInPersist<T>;
  abort: AbortController;
  /** The step running now, which a second status read waits for instead of repeating. */
  step?: Promise<void>;
  result?: Exclude<SignInStatus<T>, { status: "pending" }>;
};

/**
 * Keeps code-sdk's step-by-step sign-ins between requests in this process: begin starts one and
 * shows its link or code, a status read polls a device sign-in once it is due, a pasted code
 * completes Claude's, and the credential is saved as the member who began it. Only that member
 * in that Space reads, answers or cancels it.
 */
export class ModelSignIns<T = unknown> {
  private readonly sessions = new Map<string, Session<T>>();

  constructor(
    private readonly stepsFor: (provider: string) => SignInSteps | undefined = (provider) =>
      providerSignIn(provider)?.steps,
  ) {}

  async begin(
    input: SignInActor & { provider: string; persist: SignInPersist<T>; measure?: SignInMeasure },
  ): Promise<ModelOAuthBegin> {
    const { userId, spaceId, provider, persist, measure } = input;
    const steps = this.stepsFor(provider);
    if (!steps) throw new Error(`Rakazo offers no subscription sign-in for ${provider}.`);
    const started = await steps.start();
    const loginId = randomUUID();
    const mode = started.userCode ? "device-code" : "auth-url";
    this.sessions.set(loginId, {
      userId,
      spaceId,
      provider,
      measure,
      mode,
      startedAt: new Date(),
      steps,
      pending: started.pending,
      nextPollAt: 0,
      persist,
      abort: new AbortController(),
    });
    setTimeout(() => this.drop(loginId), SIGN_IN_TTL_SECONDS * 1000).unref();
    const shown = { loginId, provider, verificationUri: started.url };
    return started.userCode
      ? {
          ...shown,
          expiresInSeconds: SIGN_IN_TTL_SECONDS,
          mode: "device-code",
          userCode: started.userCode,
        }
      : { ...shown, expiresInSeconds: SIGN_IN_TTL_SECONDS, mode: "auth-url" };
  }

  private drop(loginId: string): void {
    this.sessions.get(loginId)?.abort.abort(new Error("Sign-in cancelled."));
    this.sessions.delete(loginId);
  }

  /** The member's own sign-in: no one else reads, answers or cancels it. */
  private own(loginId: string, actor: SignInActor): Session<T> | undefined {
    const session = this.sessions.get(loginId);
    return session?.userId === actor.userId && session.spaceId === actor.spaceId
      ? session
      : undefined;
  }

  /** Saves the credential code-sdk returned, as the member who began the sign-in. */
  private async save(session: Session<T>, credentials: OAuthCredentials): Promise<void> {
    const { userId, spaceId, provider, mode, abort } = session;
    try {
      const value = await runAsTenant({ userId, spaceId }, () =>
        session.persist({
          credential: { ...credentials, type: "oauth" },
          mode,
          signal: abort.signal,
        }),
      );
      session.result = { status: "connected", value, provider };
    } catch (error) {
      const refused = error instanceof ModelSignInError;
      if (!refused) getLogger().error("model sign-in not saved", error);
      const message = refused ? error.message : SIGN_IN_SAVE_FAILED;
      session.result = { status: "error", error: message, provider };
    }
  }

  /** Runs one step at a time; a provider refusal shows fixed text, never its words. */
  private run(session: Session<T>, step: () => Promise<OAuthCredentials | undefined>) {
    session.step ??= step()
      .then(
        (credentials) => credentials && this.save(session, credentials),
        () => {
          session.result = { status: "error", error: SIGN_IN_FAILED, provider: session.provider };
        },
      )
      .finally(() => {
        session.step = undefined;
      });
    return session.step;
  }

  /** One poll of a device sign-in, once the provider's interval has passed. */
  private poll(session: Session<T>) {
    const { poll } = session.steps;
    if (!poll || session.result || Date.now() < session.nextPollAt) return session.step;
    return this.run(session, async () => {
      const polled = await poll(session.pending);
      if (polled.status === "failed") throw new Error(polled.error);
      if (polled.status === "complete") return polled.credentials;
      session.pending = polled.pending ?? session.pending;
      session.nextPollAt = Date.now() + polled.nextPollMs;
      return undefined;
    });
  }

  async submit(loginId: string, actor: SignInActor, code: string): Promise<{ ok: true }> {
    const session = this.own(loginId, actor);
    if (!session) throw new ModelSignInError(SIGN_IN_NOT_FOUND);
    if (session.result?.status === "error") throw new ModelSignInError(session.result.error);
    if (!code.trim()) throw new ModelSignInError("Paste an authorization code or callback URL.");
    const { complete } = session.steps;
    if (complete) await this.run(session, () => complete(code.trim(), session.pending));
    return { ok: true };
  }

  /** A sign-in still waiting for the person, for a step only the app saw. */
  async pendingSignIn(loginId: string, actor: SignInActor): Promise<SignInPending | undefined> {
    const session = this.own(loginId, actor);
    if (!session || session.result) return undefined;
    const { userId, provider, mode, startedAt, measure } = session;
    return { userId, provider, mode, startedAt, measure };
  }

  /** How the sign-in stands. A failed one is forgotten once read; `take` forgets a saved one. */
  async status(loginId: string, actor: SignInActor, take = false): Promise<SignInStatus<T>> {
    const session = this.own(loginId, actor);
    if (!session) return { status: "error", error: SIGN_IN_NOT_FOUND };
    await this.poll(session);
    if (!session.result) return { status: "pending" };
    if (take || session.result.status === "error") this.drop(loginId);
    return session.result;
  }

  cancel(loginId: string, actor: SignInActor): void {
    if (this.own(loginId, actor)) this.drop(loginId);
  }
}
