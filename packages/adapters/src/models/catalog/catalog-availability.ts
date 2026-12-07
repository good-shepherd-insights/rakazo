import { canonicalProviderId } from "@rakazo/contracts";
import { modelProviderDefinition } from "../model-provider-registry.js";
import type { StoredModelSecret } from "../model-secret.js";
import { parseModelSecret } from "../model-secret.js";
import type { CatalogAuth } from "./catalog-listing.js";

export const UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE =
  "This model is not available with your current sign-in. Choose another model in Settings.";

export type ModelCredentialAuthKind = "oauth" | "api_key" | "openai_compatible";

export function modelCredentialAuthKind(secret: StoredModelSecret): ModelCredentialAuthKind {
  if (secret.kind === "oauth") return "oauth";
  if (secret.kind === "openai_compatible") return "openai_compatible";
  return "api_key";
}

export function modelCredentialAuthKindFromPlaintext(plaintext: string): ModelCredentialAuthKind {
  return modelCredentialAuthKind(parseModelSecret(plaintext));
}

/**
 * A model a subscription sign-in cannot call stays off it; a stored API key can still call it.
 * Browsing a disconnected provider that offers sign-in counts as the sign-in, so the model stays
 * hidden until an API key is stored.
 */
export function catalogModelAvailableForAuth(
  provider: string,
  modelId: string,
  authKind: ModelCredentialAuthKind | "disconnected",
  providerAuth?: CatalogAuth,
): boolean {
  const unserved = modelProviderDefinition(
    canonicalProviderId(provider),
  )?.subscriptionUnservedModels;
  if (!unserved) return true;
  const usesSubscription =
    authKind === "oauth" ||
    (authKind === "disconnected" && (providerAuth === "oauth" || providerAuth === "both"));
  return !usesSubscription || !unserved.includes(modelId);
}

/** Auth kinds by provider, with model-specific kinds where a model has its own connection. */
export type CatalogAuthKinds = {
  byProvider?: Readonly<Partial<Record<string, ModelCredentialAuthKind>>>;
  byModel?: Readonly<
    Partial<Record<string, Partial<Record<string, ModelCredentialAuthKind | "disconnected">>>>
  >;
};

/** The entries the given provider credentials can actually call. */
export function availableForAuth<T extends { provider: string; id: string; auth: CatalogAuth }>(
  entries: readonly T[],
  { byProvider = {}, byModel = {} }: CatalogAuthKinds = {},
): T[] {
  return entries.filter((entry) =>
    catalogModelAvailableForAuth(
      entry.provider,
      entry.id,
      byModel[entry.provider]?.[entry.id] ?? byProvider[entry.provider] ?? "disconnected",
      entry.auth,
    ),
  );
}
