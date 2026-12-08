import type { AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import { canonicalProviderId } from "@rakazo/contracts";
import { MISSING_MODEL_RUN_ERROR } from "@rakazo/core";
import type { SavedDeploymentModel } from "../../models/deployment-model.js";
import {
  loadAdminDeploymentModelKey,
  matchingAdminDeploymentModel,
  resolveDeploymentModel,
} from "../../models/deployment-model.js";
import {
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../../models/model-provider-allowlist.js";
import {
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  resolveMemberMainModel,
  selectConfiguredModel,
  selectedOrganizationModelConnection,
} from "../../models/model-roles.js";
import {
  findConnectedModelCredential,
  loadStoredModelSecret,
  ModelConnectionGoneError,
  PINNED_PROVIDER_NOT_CONNECTED,
  UnavailableModelForAuthError,
  validateConnectedModelChoice,
} from "../../models/model-selection.js";
import type { FleetPrepareDeps } from "../../tools/fleet-tools.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";

export function runtimeFallbackModel(runtime: AgentRuntime) {
  return runtime.describe().capabilities.scripted ? { provider: "scripted", id: "scripted" } : null;
}

export function isTerminalModelSetupError(error: unknown): boolean {
  return error instanceof UnavailableModelForAuthError;
}

export async function fleetPrepareDeps(
  deps: ExecutorDeps,
  scope: { userId: string; spaceId: string },
): Promise<FleetPrepareDeps> {
  return {
    prisma: deps.prisma,
    ...(deps.inboundEmailDomain ? { inboundEmailDomain: deps.inboundEmailDomain } : {}),
    modelChange: {
      secretStore: deps.secretStore,
      defaultModel: async () => {
        const [main, settings] = await Promise.all([
          resolveMemberMainModel(deps, scope),
          deps.prisma.deploymentSettings.findUnique({ where: { id: "default" } }),
        ]);
        const selected = selectConfiguredModel({
          override: null,
          overrideCredential: null,
          main,
          defaults: {
            settings,
            deployment: deps.deploymentModelConfigured ? resolveDeploymentModel() : null,
          },
        });
        return { provider: selected.provider ?? null, model: selected.id ?? null };
      },
    },
  };
}

function operatorModelKey(deps: ExecutorDeps, provider: string) {
  return provider === resolveDeploymentModel().provider ? deps.deploymentModelKey : undefined;
}

export async function resolveModelKey(...args: Parameters<typeof resolveModelKeyMaterial>) {
  const [deps, userId, spaceId, , provider] = args;
  const selectedConnection = args[7]?.connectionId;
  if (selectedConnection?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX)) {
    return resolveOrganizationModelKey(
      deps,
      { userId, spaceId },
      selectedConnection,
      provider,
      args[5],
      args[6],
    );
  }
  const credential = args[3];
  const material = await resolveModelKeyMaterial(...args);
  const deployment = resolveDeploymentModel();
  // Host auth is allowed only for the deployment provider that explicitly opted into it.
  const keyless =
    (provider === "scripted" && deps.runtime?.describe().capabilities.scripted) ||
    (!credential && deployment.provider === provider && deployment.hostCredentials);
  // Use the OpenRouter fallback only when no explicit key overrides it.
  const runtimeKey =
    material.apiKey === undefined && (provider === "openrouter" || provider === "scripted")
      ? process.env.OPENROUTER_API_KEY
      : undefined;
  if (!material.apiKey?.trim() && !runtimeKey?.trim() && !keyless) {
    throw new UnavailableModelForAuthError(MISSING_MODEL_RUN_ERROR);
  }
  const apiKey = material.apiKey ?? runtimeKey;
  if (apiKey) args[6]?.([apiKey]);
  return {
    ...material,
    apiKey,
    redact: [...new Set([...material.redact, ...(apiKey ? [apiKey] : [])])],
    connectionId: credential?.id,
  };
}

export async function resolveOrganizationModelKey(
  deps: Pick<ExecutorDeps, "prisma" | "secretStore">,
  scope: { userId: string; spaceId: string },
  connectionId: string,
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
): Promise<
  Awaited<ReturnType<typeof resolveModelKeyMaterial>> & {
    connectionId: string;
  }
> {
  if (!modelProviderAllowed(modelProviderAllowlist(), provider))
    throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  const row = await selectedOrganizationModelConnection(
    deps.prisma,
    scope,
    connectionId,
    provider,
    modelId,
  );
  if (!row)
    throw new UnavailableModelForAuthError(
      "Choose an available organization model or switch to your saved model.",
    );
  const stored = await deps.secretStore.load(row.ciphertext, row.secretId);
  // compat-shim(after v0.20.0): organization connections saved before keys were stored bare
  const apiKey = stored.startsWith("{")
    ? ((JSON.parse(stored) as { key?: string }).key ?? "")
    : stored;
  const redact = [apiKey];
  registerSecrets?.(redact);
  if (!apiKey.trim()) throw new UnavailableModelForAuthError(MISSING_MODEL_RUN_ERROR);
  return { apiKey, redact, connectionId };
}

async function resolveModelKeyMaterial(
  deps: ExecutorDeps,
  userId: string,
  spaceId: string,
  credential: {
    id: string;
    secretId: string;
    provider: string;
    defaultModel?: string | null;
  } | null,
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
  {
    requireStoredSecret = false,
    fixedPersonalConnection = false,
    adminSettings,
  }: {
    requireStoredSecret?: boolean;
    connectionId?: string;
    fixedPersonalConnection?: boolean;
    /** The same settings snapshot used to choose the deployment fallback. */
    adminSettings?: SavedDeploymentModel | null;
  } = {},
): Promise<{
  apiKey?: string;
  /** The key is the user's own stored connection, not the deployment's. */
  ownCredential?: true;
  redact: string[];
}> {
  if (credential) {
    if (canonicalProviderId(credential.provider) !== canonicalProviderId(provider))
      throw new UnavailableModelForAuthError("Model connection does not match provider");
    if (!modelProviderAllowed(modelProviderAllowlist(), credential.provider))
      throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
    const secret = await loadStoredModelSecret(
      deps.prisma,
      deps.secretStore,
      userId,
      credential.secretId,
    );
    if (secret.status === "missing") {
      if (fixedPersonalConnection)
        throw new ModelConnectionGoneError("Connect that model provider again.");
      if (requireStoredSecret)
        throw new ModelConnectionGoneError("Backup model credential is no longer available");
      return { apiKey: operatorModelKey(deps, provider), redact: [] };
    }
    if (secret.status === "unreadable")
      throw new Error("Stored model credential is corrupt. Connect the provider again.");
    registerSecrets?.([secret.plaintext]);
    return { apiKey: secret.plaintext, ownCredential: true, redact: [secret.plaintext] };
  }
  if (requireStoredSecret)
    throw new ModelConnectionGoneError("Backup model credential is no longer available");
  const admin = matchingAdminDeploymentModel(adminSettings, provider, modelId);
  return {
    apiKey: admin
      ? await loadAdminDeploymentModelKey(deps.secretStore, admin.cipher)
      : operatorModelKey(deps, provider),
    redact: [],
  };
}

/**
 * Translate resolved credentials consistently for every run path. The thinking level is only
 * the chat, bot or role choice.
 */
export function resolvedModelRunFields(
  resolved: Awaited<ReturnType<typeof resolveModelKey>>,
  thinkingLevel?: string | null,
): Omit<AgentRunRequest["model"], "provider" | "id"> {
  return {
    connectionId: resolved.connectionId,
    apiKey: resolved.apiKey,
    thinkingLevel: (thinkingLevel ?? null) as AgentRunRequest["model"]["thinkingLevel"],
  };
}

/**
 * A role row's model on its own connection, or on the deployment's.
 * The connection is returned with the key so a run can record which one served it.
 */
export async function resolveConnectedModelKey(
  deps: ExecutorDeps,
  scope: { userId: string; spaceId: string },
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
  requireStoredSecret = false,
  credentialId?: string,
) {
  // Before validation, which can probe a stored connection's live catalog: a refused
  // provider is not contacted, and its refusal is not replaced by a failed probe.
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
    throw new UnavailableModelForAuthError(MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  }
  if (credentialId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX))
    return {
      credential: null,
      resolved: await resolveOrganizationModelKey(
        deps,
        scope,
        credentialId,
        provider,
        modelId,
        registerSecrets,
      ),
    };
  const validationError = await validateConnectedModelChoice(
    deps.prisma,
    deps.secretStore,
    scope,
    provider,
    modelId,
    { credentialId },
  );
  if (validationError === PINNED_PROVIDER_NOT_CONNECTED && !credentialId) {
    const adminSettings = await deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    });
    if (matchingAdminDeploymentModel(adminSettings, provider, modelId)) {
      const resolved = await resolveModelKey(
        deps,
        scope.userId,
        scope.spaceId,
        null,
        provider,
        modelId,
        registerSecrets,
        { adminSettings },
      );
      return { credential: null, resolved };
    }
  }
  if (validationError) throw new Error(validationError);
  const credential = await findConnectedModelCredential(
    deps.prisma,
    deps.secretStore,
    scope,
    provider,
    modelId,
    { credentialId },
  );
  if (!credential) throw new Error(PINNED_PROVIDER_NOT_CONNECTED);
  const resolved = await resolveModelKey(
    deps,
    scope.userId,
    scope.spaceId,
    credential,
    provider,
    modelId,
    registerSecrets,
    { requireStoredSecret: requireStoredSecret && Boolean(credentialId || credential) },
  );
  return { credential, resolved };
}

export async function resolveConnectedRunModel(
  deps: ExecutorDeps,
  scope: { userId: string; spaceId: string },
  provider: string,
  modelId: string,
  registerSecrets?: (values: string[]) => void,
  requireStoredSecret = false,
  /** A fallback's own effort from its role list. */
  thinkingLevel?: string | null,
  /** The connection a role row is pinned to. */
  credentialId?: string,
): Promise<AgentRunRequest["model"]> {
  const { resolved } = await resolveConnectedModelKey(
    deps,
    scope,
    provider,
    modelId,
    registerSecrets,
    requireStoredSecret,
    credentialId,
  );
  return {
    provider,
    id: modelId,
    ...(credentialId ? { connectionId: credentialId } : {}),
    ...resolvedModelRunFields(resolved, thinkingLevel),
  };
}

export async function resolveRunModel(
  deps: ExecutorDeps,
  scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  },
): Promise<AgentRunRequest["model"]> {
  // The bot's model is shared config; the credential that runs it stays the run user's.
  const override = scope.botId
    ? await deps.prisma.bot.findFirst({
        where: { id: scope.botId, spaceId: scope.spaceId },
        select: {
          modelProvider: true,
          modelId: true,
          modelCredentialId: true,
          thinkingLevel: true,
        },
      })
    : null;
  const hasOverride = Boolean(override?.modelProvider && override.modelId);
  const [overrideCredential, main, settings] = await Promise.all([
    hasOverride
      ? findConnectedModelCredential(
          deps.prisma,
          deps.secretStore,
          scope,
          override!.modelProvider!,
          override!.modelId,
          { preferredCredentialId: override!.modelCredentialId },
        )
      : Promise.resolve(null),
    resolveMemberMainModel(deps, scope),
    deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    }),
  ]);
  const selected = selectConfiguredModel({
    override,
    overrideCredential,
    main,
    defaults: {
      settings,
      deployment: deps.deploymentModelConfigured ? resolveDeploymentModel() : null,
    },
  });
  const { credential, thinkingLevel } = selected;
  let { provider, id } = selected;
  if (!provider || !id) {
    const runtimeFallback = runtimeFallbackModel(deps.runtime);
    provider ??= runtimeFallback?.provider;
    id ??= runtimeFallback?.id ?? null;
  }
  if (!provider || !id) throw new Error(MISSING_MODEL_RUN_ERROR);
  // The key is resolved for the provider that won above, not before it is known.
  const resolved = await resolveModelKey(
    deps,
    scope.userId,
    scope.spaceId,
    credential,
    provider,
    id,
    undefined,
    {
      adminSettings: settings,
      connectionId: selected.connectionId,
      fixedPersonalConnection: selected.fixedPersonalConnection,
      requireStoredSecret: Boolean(selected.connectionId),
    },
  );
  return {
    provider,
    id,
    ...resolvedModelRunFields(resolved, thinkingLevel),
  };
}
