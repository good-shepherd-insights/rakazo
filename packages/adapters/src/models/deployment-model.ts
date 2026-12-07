import type { SecretStore } from "@rakazo/adapter-kit";
import { canonicalProviderId } from "@rakazo/contracts";
import type { CatalogListing } from "./catalog/catalog-listing.js";
import { hiddenListedModel, listModelCatalog } from "./catalog/catalog-listing.js";
import {
  defaultModelCredentials,
  defaultModelId,
  defaultModelProvider,
} from "./default-model-env.js";
import { LOCAL_PROVIDER_ID, localModelIds } from "./local-provider-id.js";

import { modelProviderDefinition, modelProviders } from "./model-provider-registry.js";
import { parseModelSecret } from "./model-secret.js";
import { hostCredentialsAvailable } from "./provider-env-keys.js";

export const DEFAULT_OPENROUTER_MODEL_ID = modelProviders.openrouter.deployment.defaultModel;

/** The kind of host credentials a provider authenticates with, e.g. "AWS IAM". */
export function hostCredentialSource(provider: string): string {
  return modelProviderDefinition(provider)?.hostCredentials?.source ?? "host";
}

/**
 * The deployment-wide model default: which provider a run falls back to when no user
 * credential applies, and the key for that provider.
 *
 * Keyless host authentication requires explicit opt-in and a model id. Bedrock resolves
 * its credential chain (including instance roles) at request time; local models must be
 * declared by the operator; the Claude Code CLI uses the operator's own sign-in on this host;
 * other providers must report host credentials in the process environment. Host credentials
 * never become `key`.
 *
 * Vendor env names and model ids live in the model provider registry, not in core.
 */
export function resolveDeploymentModel(env: NodeJS.ProcessEnv = process.env) {
  const provider = defaultModelProvider(env);
  // An unknown provider gets no key rather than another vendor's.
  const deployment = modelProviderDefinition(provider)?.deployment;
  const explicitModel = defaultModelId(env);
  const key = deployment ? env[deployment.keyEnv] : undefined;
  const hostCredentials =
    !key &&
    Boolean(explicitModel) &&
    defaultModelCredentials(env) === "host" &&
    (provider === LOCAL_PROVIDER_ID
      ? localModelIds(env).includes(explicitModel!)
      : modelProviderDefinition(provider)?.hostCredentials?.resolvedAtRequest ||
        hostCredentialsAvailable(provider));
  return {
    provider,
    model: explicitModel || deployment?.defaultModel || DEFAULT_OPENROUTER_MODEL_ID,
    key,
    configured: Boolean(key) || hostCredentials,
    hostCredentials,
  };
}

/** Record id binding the key an admin saved for everyone to the deployment's settings row. */
export const DEPLOYMENT_MODEL_RECORD = "deployment-model";

/** The deployment settings row's fields that hold an admin's default model for everyone. */
export type SavedDeploymentModel = {
  defaultModelProvider?: string | null;
  defaultModelId?: string | null;
  deploymentModelProvider?: string | null;
  deploymentModelId?: string | null;
  deploymentModelCredentialCipher?: string | null;
};

/**
 * The model and key an admin connected for everyone, while they apply. The provider allowlist
 * governs it like any connection an app account makes.
 */
export function adminDeploymentModel(
  settings: SavedDeploymentModel | null | undefined,
): { provider: string; modelId: string; cipher: string } | null {
  const provider = settings?.deploymentModelProvider?.trim();
  const modelId = settings?.deploymentModelId?.trim();
  const cipher = settings?.deploymentModelCredentialCipher;
  if (!provider || !modelId || !cipher) return null;
  if (
    !listModelCatalog().some(
      (entry) =>
        entry.provider === provider && entry.id === modelId && eligibleDeploymentModel(entry),
    )
  )
    return null;
  return { provider, modelId, cipher };
}

export function matchingAdminDeploymentModel(
  settings: SavedDeploymentModel | null | undefined,
  provider: string,
  modelId: string,
) {
  const saved = adminDeploymentModel(settings);
  return saved &&
    canonicalProviderId(saved.provider) === canonicalProviderId(provider) &&
    saved.modelId === modelId
    ? saved
    : null;
}

export async function loadAdminDeploymentModelKey(
  secretStore: Pick<SecretStore, "load">,
  cipher: string,
): Promise<string> {
  const secret = parseModelSecret(await secretStore.load(cipher, DEPLOYMENT_MODEL_RECORD));
  if (secret.kind !== "api_key") throw new Error("Invalid deployment model credential");
  return secret.key;
}

/**
 * Providers an admin can connect for everyone with a key alone, and the models each runs. Ones
 * that need routing ids, a sign-in or an endpoint stay operator configuration.
 */
export function deploymentModelProviders(): {
  id: string;
  name: string;
  models: { id: string; label: string }[];
}[] {
  const providers = new Map<
    string,
    { id: string; name: string; models: { id: string; label: string }[] }
  >();
  for (const entry of listModelCatalog()) {
    if (!eligibleDeploymentModel(entry)) continue;
    const provider = providers.get(entry.provider) ?? {
      id: entry.provider,
      name: entry.providerName ?? entry.provider,
      models: [],
    };
    provider.models.push({ id: entry.id, label: entry.label });
    providers.set(entry.provider, provider);
  }
  return [...providers.values()];
}

function eligibleDeploymentModel(entry: CatalogListing): boolean {
  return (
    !entry.placeholder &&
    !entry.endpointPresets &&
    !entry.routingFields?.length &&
    (entry.auth === "api-key" || entry.auth === "both") &&
    !modelProviderDefinition(entry.provider)?.requiresHostConfiguration &&
    !hiddenListedModel(entry)
  );
}
