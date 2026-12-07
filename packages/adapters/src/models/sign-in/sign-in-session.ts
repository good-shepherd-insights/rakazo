import type { OAuthCredential } from "@mastra/code-sdk/auth/types";
import type { ModelOAuthSignInMode } from "@rakazo/contracts";

// hand-rolled: HR-120 UNAPPROVED (awaiting owner approval)

export const CHATGPT_OAUTH_PROVIDER = "openai-codex";
export const ANTHROPIC_OAUTH_PROVIDER = "anthropic";

/** How long a sign-in's link or code stays open; providers give about 15 minutes. */
export const SIGN_IN_TTL_SECONDS = 15 * 60;
export const SIGN_IN_NOT_FOUND = "Sign-in session not found. Start sign-in again.";
export const SIGN_IN_FAILED = "Sign-in failed. Start again.";
export const SIGN_IN_SAVE_FAILED = "Could not save the sign-in. Try again.";

/** Kept with a sign-in whose steps are measured: the app it began in and which try it is. */
export type SignInMeasure = { surface?: string; attempt: number };

/** A sign-in that gave the person a link or code and is waiting for them. */
export type SignInPending = {
  userId: string;
  provider: string;
  mode: ModelOAuthSignInMode;
  startedAt: Date;
  measure?: SignInMeasure;
};

export type SignInActor = { userId: string; spaceId: string };

/** What code-sdk's login returned, handed to the save. */
export type SignInConnected = {
  credential: OAuthCredential;
  mode: ModelOAuthSignInMode;
  signal: AbortSignal;
};

/** Saves a finished sign-in's credential, as its member, after the request that began it ended. */
export type SignInPersist<T> = (login: SignInConnected) => Promise<T>;

export type SignInStatus<T> =
  | { status: "pending" }
  | { status: "connected"; value: T; provider: string }
  | { status: "error"; error: string; provider?: string };

/** A pasted-code sign-in the user has to correct or start again. */
export class ModelSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelSignInError";
  }
}
