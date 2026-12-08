import type { SecretStore } from "@rakazo/adapter-kit";
import { canonicalProviderId } from "@rakazo/contracts";
import { agentCli } from "../cli-models/agent-clis.js";
import {
  GatewayRegistry,
  getProviderConfig,
} from "../providers/agent-runtime/mastra/mastra-model-registry.js";
import {
  defaultModelCredentials,
  defaultModelId,
  defaultModelProvider,
} from "./default-model-env.js";
import { modelProviderAllowed, modelProviderAllowlist } from "./model-provider-allowlist.js";

/** The kind of host credentials a provider authenticates with: an agent CLI's own sign-in. */
export function hostCredentialSource(provider: string): string {
  return agentCli(provider) ? "CLI" : "host";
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
 * The key's env name comes from Mastra's provider config. There is no built-in default model:
 * the deployment model applies only when the operator sets DEFAULT_MODEL.
 */
export function resolveDeploymentModel(env: NodeJS.ProcessEnv = process.env) {
  const provider = defaultModelProvider(env);
  // An unknown provider gets no key rather than another vendor's.
  const config = getProviderConfig(provider);
  const explicitModel = defaultModelId(env);
  const key = [config?.apiKeyEnvVar ?? []]
    .flat()
    .map((name) => env[name])
    .find(Boolean);
  const hostCredentials =
    !key &&
    Boolean(explicitModel) &&
    defaultModelCredentials(env) === "host" &&
    agentCli(provider) !== undefined;
  return {
    provider,
    model: explicitModel ?? "",
    key,
    configured: Boolean(explicitModel) && (Boolean(key) || hostCredentials),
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
    !eligibleDeploymentProvider(provider) ||
    !getProviderConfig(provider)?.models.includes(modelId)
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
  const stored = await secretStore.load(cipher, DEPLOYMENT_MODEL_RECORD);
  // compat-shim(after v0.20.0): deployment keys saved before keys were stored bare
  return stored.startsWith("{") ? ((JSON.parse(stored) as { key?: string }).key ?? "") : stored;
}

/**
 * Providers an admin can connect for everyone with a key alone, and the models each runs.
 */
export function deploymentModelProviders(): {
  id: string;
  name: string;
  models: { id: string; label: string }[];
}[] {
  return Object.entries(GatewayRegistry.getInstance().getProviders())
    .filter(([id]) => eligibleDeploymentProvider(id))
    .map(([id, config]) => ({
      id,
      name: config.name,
      models: config.models.map((model) => ({ id: model, label: model })),
    }));
}

function eligibleDeploymentProvider(provider: string): boolean {
  return modelProviderAllowed(modelProviderAllowlist(), provider);
}
