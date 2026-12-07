import type { CredentialStore, OAuthCredential } from "@mastra/code-sdk/auth/types";
import type { AgentModelOAuthCredential, SecretStore } from "@rakazo/adapter-kit";
import { MODEL_SIGN_IN_EXPIRED_ERROR } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { advisoryLock } from "../../locks/advisory-lock.js";
import { withRefreshLock } from "../../locks/refresh-lock.js";
import { providerSignIn } from "../../providers/model/model-providers.js";
import { holdSecretNotifications } from "../../secrets/secret-store-factory.js";
import type { StoredModelSecret } from "../model-secret.js";
import { parseModelSecret, serializeModelSecret } from "../model-secret.js";
import { UnavailableModelForAuthError } from "../model-selection.js";

// hand-rolled: HR-92 UNAPPROVED (awaiting owner approval)

type Db = Pick<PrismaClient, "$transaction">;
type Secrets = Pick<SecretStore, "load" | "put">;
type Scope = { userId: string; spaceId: string };

/**
 * Runs `work` on the account's stored model secret under the database lock every process takes
 * for it, so a rotating refresh token is spent once; the change is announced after commit.
 */
function withStoredSecret<T>(
  db: Db,
  secrets: Secrets,
  scope: Scope,
  secretId: string,
  work: (
    secret: StoredModelSecret | undefined,
    save: (next: StoredModelSecret) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const lock = (tx: Parameters<typeof advisoryLock>[0]) =>
    advisoryLock(tx, "model-sign-in", secretId);
  return holdSecretNotifications(() =>
    withRefreshLock(db, lock, async (tx) => {
      const row = await tx.secret.findFirst({
        where: { id: secretId, userId: scope.userId, spaceId: null },
        select: { ciphertext: true },
      });
      const secret = row && parseModelSecret(await secrets.load(row.ciphertext, secretId));
      return work(secret ?? undefined, async (next) => {
        const context = { operationId: "cred", traceId: "cred-refresh", ...scope };
        const sealed = await secrets.put(
          serializeModelSecret(next),
          { ...context, signal: new AbortController().signal },
          { recordId: secretId },
        );
        await tx.secret.update({
          where: { id: secretId },
          data: { ciphertext: sealed.ciphertext },
        });
      });
    }),
  );
}

/** Changes a stored connection's settings under the lock refreshes take; false when it is gone. */
export function updateStoredModelSecret(
  db: Db,
  secrets: Secrets,
  scope: Scope,
  secretId: string,
  update: (secret: StoredModelSecret) => StoredModelSecret | null,
): Promise<boolean> {
  return withStoredSecret(db, secrets, scope, secretId, async (secret, save) => {
    if (!secret) return false;
    const next = update(secret);
    if (next) await save(next);
    return true;
  });
}

/**
 * code-sdk's `CredentialStore` over one account's stored, encrypted subscription sign-in: an
 * expired token is renewed with the provider's code-sdk `refreshToken` under the database lock,
 * adopting a copy another process renewed meanwhile, and the new tokens are stored sealed.
 */
export class StoredSignIn implements CredentialStore {
  readonly allowEnvironmentFallback = false;

  constructor(
    private readonly db: Db,
    private readonly secrets: Secrets,
    private readonly scope: Scope,
    private readonly secretId: string,
    private readonly provider: string,
    private credential: OAuthCredential,
  ) {}

  reload(): void {}

  get(provider: string): OAuthCredential | undefined {
    return provider === this.provider ? this.credential : undefined;
  }

  getStoredApiKey(): undefined {
    return undefined;
  }

  async getApiKey(provider: string): Promise<string | undefined> {
    if (provider !== this.provider) return undefined;
    if (Date.now() < this.credential.expires) return this.credential.access;
    const signIn = providerSignIn(provider)?.signIn;
    if (!signIn) throw new Error(`Rakazo offers no subscription sign-in for ${provider}.`);
    const { db, secrets, scope, secretId } = this;
    this.credential = await withStoredSecret(db, secrets, scope, secretId, async (stored, save) => {
      if (stored?.kind !== "oauth" || stored.reconnectRequired)
        throw new Error(MODEL_SIGN_IN_EXPIRED_ERROR);
      if (Date.now() < stored.credential.expires) return stored.credential;
      const fresh = await signIn.refreshToken(stored.credential);
      // A field the provider does not send again, such as a refresh token it keeps, stays.
      const credential = { ...stored.credential, ...fresh, type: "oauth" as const };
      await save({ ...stored, credential });
      return credential;
    });
    return this.credential.access;
  }
}

/**
 * A stored connection's secret and key for a run, the judge or voice. A sign-in comes with its
 * store, renewed first when expired, so the key is the one its requests start with.
 */
export async function storedModelKey(
  db: Db,
  secrets: Secrets,
  scope: Scope,
  connection: { secretId: string; provider: string },
  plaintext: string,
): Promise<{
  secret: Exclude<StoredModelSecret, { reconnectRequired: true }>;
  apiKey: string;
  oauth?: { credential: AgentModelOAuthCredential; store: StoredSignIn };
}> {
  const secret = parseModelSecret(plaintext);
  if (secret.kind === "api_key") return { secret, apiKey: secret.key };
  if (secret.kind === "openai_compatible") return { secret, apiKey: secret.apiKey ?? "" };
  if (secret.reconnectRequired) throw new UnavailableModelForAuthError(MODEL_SIGN_IN_EXPIRED_ERROR);
  const { secretId, provider } = connection;
  const store = new StoredSignIn(db, secrets, scope, secretId, provider, secret.credential);
  const apiKey = (await store.getApiKey(provider)) ?? secret.credential.access;
  const credential = store.get(provider) ?? secret.credential;
  return { secret: { ...secret, credential }, apiKey, oauth: { credential, store } };
}
