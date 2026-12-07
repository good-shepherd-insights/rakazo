import {
  DecisionProviderError,
  SecretNotFoundError,
  SecretStoreUnavailableError,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import { ContentDecryptionError } from "@rakazo/db";
import {
  ModelConnectionGoneError,
  UnavailableModelForAuthError,
} from "../models/model-selection.js";
import { isPermanentDecryptFailure } from "../secrets/secrets.js";

/** A request for zero data retention that the chosen checker cannot enforce. */
export class DataRetentionRefusedError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message, "DATA_RETENTION_UNSUPPORTED");
    this.name = "DataRetentionRefusedError";
  }
}

/** The reviewer a member or backup chose has no connection to run on. */
export class CheckerConnectionUnavailableError extends Error {
  constructor() {
    super("Selected checker connection is unavailable");
    this.name = "CheckerConnectionUnavailableError";
  }
}

/** The deployment's reviewer kind cannot be built: a missing verifier key or an unknown kind. */
export class AutoReviewSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutoReviewSetupError";
  }
}

export type AutoReviewFailureCode =
  | "connection_unavailable"
  | "model_unavailable"
  | "decision_auth"
  | "provider_construction"
  | "decrypt"
  | "unexpected";

/** What a card and its audit show for a reviewer that could not run. */
export const AUTO_REVIEW_FAILURE_REASONS: Record<AutoReviewFailureCode, string> = {
  connection_unavailable: "Checker connection is unavailable.",
  model_unavailable: "Checker model is unavailable.",
  decision_auth: "Checker could not authenticate.",
  provider_construction: "Checker is not set up.",
  decrypt: "Checker connection could not be read.",
  unexpected: "Checker could not complete the review.",
};

export function autoReviewFailureCode(error: unknown): AutoReviewFailureCode {
  if (
    error instanceof CheckerConnectionUnavailableError ||
    error instanceof ModelConnectionGoneError
  )
    return "connection_unavailable";
  if (error instanceof UnavailableModelForAuthError || error instanceof DataRetentionRefusedError)
    return "model_unavailable";
  if (error instanceof DecisionProviderError)
    return error.kind === "authentication" ? "decision_auth" : "provider_construction";
  if (error instanceof AutoReviewSetupError) return "provider_construction";
  if (
    error instanceof ContentDecryptionError ||
    error instanceof SecretStoreUnavailableError ||
    error instanceof SecretNotFoundError ||
    isPermanentDecryptFailure(error)
  )
    return "decrypt";
  return "unexpected";
}
