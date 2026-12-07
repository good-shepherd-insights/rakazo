import type {
  ModelConnectInput,
  ModelCredential,
  ModelSettings,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  assertHeaderSafeApiKey,
  canonicalProviderId,
  MAX_ENABLED_MODEL_IDS,
  modelOutputLeavesInputRoom,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import { supportedThinkingLevels } from "../runtime/thinking-levels.js";
import { modelCredentialAuthKind } from "./catalog/catalog-availability.js";
import { compatibleEndpointPreset } from "./compatible-endpoint-presets.js";
import {
  cloudflareModelConfigMessage,
  cloudflareModelRouting,
  isCloudflareModelProvider,
} from "./endpoints/cloudflare-ai-gateway.js";
import {
  assertAllowedOpenAiCompatibleUrl,
  assertHttpsForKeyedOpenAiCompatibleUrl,
} from "./endpoints/openai-compatible-url.js";
import { openAiCompatibleVisionModelIds } from "./model-modalities.js";
import { modelProviderDefinition } from "./model-provider-registry.js";
import { compatibleModelCard } from "./model-resolver.js";
import type { StoredModelSecret } from "./model-secret.js";
import { parseModelSecret, serializeModelSecret } from "./model-secret.js";
import { enabledOpenAiCompatibleModelIds } from "./model-selection.js";
import { connectionModelSettings } from "./model-settings.js";
import {
  catalogKnowsModel,
  modelIdSupportsImages,
  updateModelImageCapabilities,
} from "./model-vision.js";
import { isRetiredProvider } from "./retired-providers.js";
import { CHATGPT_OAUTH_PROVIDER } from "./sign-in/sign-in-session.js";

// hand-rolled: HR-95 UNAPPROVED (awaiting owner approval)
function prepareOpenAiCompatibleConnect(
  input: {
    baseUrl?: string;
    modelId?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  },
  policy?: { allowPrivate?: boolean },
): {
  baseUrl: string;
  modelId: string;
  apiKey?: string;
} {
  const baseUrl = input.baseUrl?.trim();
  const modelId = input.modelId?.trim();
  if (!baseUrl) throw new Error("Base URL is required for OpenAI-compatible models");
  if (!modelId) throw new Error("Model id is required for OpenAI-compatible models");
  const allowed = assertAllowedOpenAiCompatibleUrl(baseUrl, policy);
  const apiKey = input.apiKey?.trim();
  assertHttpsForKeyedOpenAiCompatibleUrl(
    allowed,
    apiKey,
    Object.keys(input.headers ?? {}).length > 0,
  );
  const normalized = allowed.href;
  return apiKey ? { baseUrl: normalized, modelId, apiKey } : { baseUrl: normalized, modelId };
}

// primitive: none (the HR-95 region ends here; what follows is the app's own connection settings)
export type BuildModelConnectOptions = {
  /** Skip writing visionModelIds when prior plaintext was unavailable during key replacement. */
  omitVisionModelIds?: boolean;
  /** Private and loopback endpoints require explicit operator configuration. */
  allowPrivateEndpoint?: boolean;
};

export function buildModelConnectPlaintext(
  input: ModelConnectInput,
  previousPlaintext?: string,
  options?: BuildModelConnectOptions,
): string {
  const previous = tryParseModelSecret(previousPlaintext);
  const inherited = previous?.kind === "api_key" ? previous : undefined;
  const cacheCapabilities = input.cacheCapabilities ?? inherited?.cacheCapabilities;
  const contextWindow = input.contextWindow ?? inherited?.contextWindow;
  const limits = {
    ...(cacheCapabilities !== undefined ? { cacheCapabilities } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
  // Only a provider with the control keeps the flag; its run sends it as a provider option.
  const zdr =
    (input.zeroDataRetention ?? inherited?.zeroDataRetention) === true &&
    modelProviderDefinition(input.provider)?.dataRetentionControl
      ? { zeroDataRetention: true as const }
      : {};
  if (input.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    const policy = { allowPrivate: options?.allowPrivateEndpoint };
    const prepared = prepareOpenAiCompatibleConnect(input, policy);
    assertHeaderSafeApiKey(prepared.apiKey);
    const sameEndpoint =
      previous?.kind === "openai_compatible" && previous.baseUrl === prepared.baseUrl;
    const compatiblePrevious = sameEndpoint ? previous : undefined;
    if (input.apiKey === undefined && sameEndpoint) {
      // Revalidate the inherited key too: public endpoints must still use HTTPS.
      prepared.apiKey = prepareOpenAiCompatibleConnect(
        { ...input, apiKey: previous.apiKey },
        policy,
      ).apiKey;
    }
    const headers = input.headers ?? compatiblePrevious?.headers;
    prepareOpenAiCompatibleConnect({ ...input, apiKey: prepared.apiKey, headers }, policy);
    const previousVisionModelIds = sameEndpoint ? previous.visionModelIds : undefined;
    const maxImagesPerPrompt =
      input.maxImagesPerPrompt === null
        ? undefined
        : (input.maxImagesPerPrompt ?? (sameEndpoint ? previous.maxImagesPerPrompt : undefined));
    // A model's effort is chosen where it is used; only older apps still send one here.
    const thinkingLevel = input.thinkingLevel;
    const maxTokens = connectMaxTokens(
      input.maxTokens,
      sameEndpoint ? previous.maxTokens : undefined,
    );
    const contextWindow =
      input.contextWindow !== undefined
        ? input.contextWindow
        : sameEndpoint
          ? previous.contextWindow
          : undefined;
    if (!modelOutputLeavesInputRoom(maxTokens, contextWindow)) {
      throw new Error("Maximum output tokens must leave room for input");
    }
    const visionModelIds = updateModelImageCapabilities(
      previousVisionModelIds,
      prepared.modelId,
      input.supportsImages,
    );
    const includeVisionModelIds =
      !options?.omitVisionModelIds &&
      (input.supportsImages !== undefined || previousVisionModelIds !== undefined);
    const enabledModelIds = enabledOpenAiCompatibleModelIds(
      {
        kind: "openai_compatible",
        baseUrl: prepared.baseUrl,
        enabledModelIds: input.enabledModelIds ?? compatiblePrevious?.enabledModelIds,
      },
      prepared.modelId,
    );
    const reasoning = input.reasoning ?? compatiblePrevious?.reasoning;
    const compatibleCacheCapabilities =
      input.cacheCapabilities ?? compatiblePrevious?.cacheCapabilities;
    const secret: StoredModelSecret = {
      kind: "openai_compatible",
      baseUrl: prepared.baseUrl,
      ...(input.apiProtocol !== undefined || compatiblePrevious?.apiProtocol !== undefined
        ? { apiProtocol: input.apiProtocol ?? compatiblePrevious?.apiProtocol }
        : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(compatibleCacheCapabilities !== undefined
        ? { cacheCapabilities: compatibleCacheCapabilities }
        : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(prepared.apiKey ? { apiKey: prepared.apiKey } : {}),
      ...(includeVisionModelIds ? { visionModelIds } : {}),
      // The default is always implicit in the effective list. At the input limit,
      // keep the explicit selections rather than growing storage by one on every
      // save from a different space.
      enabledModelIds:
        enabledModelIds.length > MAX_ENABLED_MODEL_IDS
          ? enabledModelIds.filter((id) => id !== prepared.modelId)
          : enabledModelIds,
      ...(maxImagesPerPrompt !== undefined ? { maxImagesPerPrompt } : {}),
      // Settings follow the models the connection still serves.
      ...keptCompatibleModels(
        previous?.kind === "openai_compatible" ? previous.models : undefined,
        enabledModelIds,
      ),
    };
    return serializeModelSecret(secret);
  }
  const apiKey = input.apiKey?.trim();
  // The Codex transport authenticates with the OAuth JWT from ChatGPT sign-in,
  // which carries the chatgpt account id it requires. A plain API key can never
  // work there, so reject it instead of persisting a credential that only fails
  // at request time.
  if (input.provider === CHATGPT_OAUTH_PROVIDER && apiKey) {
    throw new Error(CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE);
  }
  const maxTokens = connectMaxTokens(input.maxTokens, previous?.maxTokens);
  if (!modelOutputLeavesInputRoom(maxTokens, contextWindow)) {
    throw new Error("Maximum output tokens must leave room for input");
  }
  const routing = cloudflareRoutingForConnect(input, previous);
  const models = previous?.models ? { models: previous.models } : {};
  if (apiKey) {
    if (apiKey.length < 8) throw new Error("API key must contain at least 8 characters");
    assertHeaderSafeApiKey(apiKey);
    return serializeModelSecret({
      kind: "api_key",
      key: apiKey,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...limits,
      ...routing,
      ...zdr,
      ...models,
    });
  }
  if (previous?.kind === "api_key" && previous.key.trim().length >= 8) {
    if (input.provider === CHATGPT_OAUTH_PROVIDER) {
      throw new Error(CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE);
    }
    return serializeModelSecret({
      kind: "api_key",
      key: previous.key,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...limits,
      ...routing,
      ...zdr,
      ...models,
    });
  }
  if (previous?.kind === "oauth") {
    const limit = { ...(maxTokens !== undefined ? { maxTokens } : {}), ...models };
    return serializeModelSecret(
      previous.reconnectRequired
        ? { kind: "oauth", reconnectRequired: true, ...limit }
        : { kind: "oauth", credential: previous.credential, ...limit },
    );
  }
  if (input.provider === CHATGPT_OAUTH_PROVIDER) {
    throw new Error(CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE);
  }
  throw new Error("API key must contain at least 8 characters");
}

function keptCompatibleModels(
  models: Record<string, ModelSettings> | undefined,
  enabledModelIds: readonly string[],
): { models?: Record<string, ModelSettings> } {
  if (!models) return {};
  const kept = Object.fromEntries(
    Object.entries(models).filter(([modelId]) => enabledModelIds.includes(modelId)),
  );
  return Object.keys(kept).length > 0 ? { models: kept } : {};
}

const CHATGPT_SUBSCRIPTION_REQUIRED_MESSAGE =
  "ChatGPT subscription sign-in is required for this provider.";

/** Inherited fields come from the previous secret; a corrupt one counts as absent. */
function tryParseModelSecret(plaintext?: string): StoredModelSecret | undefined {
  if (!plaintext) return undefined;
  try {
    return parseModelSecret(plaintext);
  } catch {
    return undefined;
  }
}

/**
 * Cloudflare routing is part of the saved key. Omitted fields keep
 * the previous connection's ids; a blank or unsafe value is rejected.
 */
function cloudflareRoutingForConnect(
  input: ModelConnectInput,
  previous: ReturnType<typeof tryParseModelSecret>,
): { accountId: string; gatewayId?: string } | undefined {
  if (!isCloudflareModelProvider(input.provider)) return undefined;
  const accountId =
    input.accountId !== undefined
      ? input.accountId
      : previous?.kind === "api_key"
        ? previous.accountId
        : undefined;
  const gatewayId =
    input.gatewayId !== undefined
      ? input.gatewayId
      : previous?.kind === "api_key"
        ? previous.gatewayId
        : undefined;
  const routing = cloudflareModelRouting({ provider: input.provider, accountId, gatewayId });
  if (!routing) throw new Error(cloudflareModelConfigMessage(input.provider));
  return routing;
}

/**
 * Whether the stored secret contains an API key. OAuth sign-in and a keyless
 * OpenAI-compatible server are connections without one. An unreadable secret
 * is not reported as a key — the client must not invent a stored-key state.
 */
function storedModelSecretHasApiKey(plaintext: string | undefined): boolean {
  if (!plaintext) return false;
  const parsed = parseModelSecret(plaintext);
  if (parsed.kind === "api_key") return parsed.key.trim().length > 0;
  if (parsed.kind === "openai_compatible") return Boolean(parsed.apiKey?.trim());
  return false;
}

/** `null` clears a saved limit. Omitting it keeps the previous connection's limit. */
function connectMaxTokens(
  input: number | null | undefined,
  previous: number | undefined,
): number | undefined {
  if (input === null) return undefined;
  if (input !== undefined) return input;
  return previous;
}

/** What each compatible model runs with, for the apps to show where its own settings are empty. */
function compatibleModelDefaultsDto(
  secret: Extract<StoredModelSecret, { kind: "openai_compatible" }>,
  row: { provider: string; defaultModel?: string | null; supportsImages?: boolean },
): { modelDefaults?: Record<string, ModelSettings> } {
  const entries = enabledOpenAiCompatibleModelIds(secret, row.defaultModel)
    .filter((id) => !catalogKnowsModel(row.provider, id))
    .map((id) => [id, connectionModelSettings(secret, row.provider, id, row)] as const)
    .filter(([, defaults]) => Object.keys(defaults).length > 0);
  return entries.length > 0 ? { modelDefaults: Object.fromEntries(entries) } : {};
}

function endpointName(baseUrl: string): { endpointName?: string } {
  const preset = compatibleEndpointPreset(baseUrl);
  return preset ? { endpointName: preset.name } : {};
}

/** The efforts an OpenAI-compatible model offers: its endpoint's, once it is set to think. */
export function compatibleModelThinkingLevels(
  secret: Extract<StoredModelSecret, { kind: "openai_compatible" }>,
  modelId: string,
  row?: { supportsImages?: boolean; defaultModel?: string | null },
): ThinkingLevel[] {
  return supportedThinkingLevels(
    compatibleModelCard(
      {
        provider: OPENAI_COMPATIBLE_PROVIDER_ID,
        id: modelId,
        baseUrl: secret.baseUrl,
        apiProtocol: secret.apiProtocol,
        reasoning: connectionModelSettings(secret, OPENAI_COMPATIBLE_PROVIDER_ID, modelId, row)
          .reasoning,
      },
      modelId,
    ),
  );
}

export function modelCredentialDto(
  row: {
    id: string;
    provider: string;
    label: string;
    /** Whether this connection runs the member's main model. */
    isDefault?: boolean;
    defaultModel?: string | null;
    thinkingLevel?: string | null;
    supportsImages?: boolean;
  },
  plaintext?: string,
): ModelCredential {
  const credential: ModelCredential = {
    id: row.id,
    provider: canonicalProviderId(row.provider),
    label: row.label,
    ...(modelProviderDefinition(row.provider)?.preserveModelOrder
      ? { preserveModelOrder: true }
      : {}),
    hasKey: storedModelSecretHasApiKey(plaintext),
    isDefault: row.isDefault ?? false,
    ...(row.defaultModel ? { modelId: row.defaultModel } : {}),
    // Space-scoped effort stored beside the preference's modelId; the
    // openai-compatible secret may still contribute below when unset.
    ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel as ThinkingLevel } : {}),
  };
  if (row.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
    if (!plaintext) return credential;
    const parsed = parseModelSecret(plaintext);
    return {
      ...credential,
      authKind: modelCredentialAuthKind(parsed),
      ...((parsed.kind === "oauth" && parsed.reconnectRequired) || isRetiredProvider(row.provider)
        ? { reconnectRequired: true }
        : {}),
      ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
      ...(parsed.kind !== "oauth"
        ? {
            cacheCapabilities: parsed.cacheCapabilities,
            contextWindow: parsed.contextWindow,
          }
        : {}),
      ...(parsed.kind === "api_key" && parsed.accountId ? { accountId: parsed.accountId } : {}),
      ...(parsed.kind === "api_key" && parsed.gatewayId ? { gatewayId: parsed.gatewayId } : {}),
      ...(parsed.kind === "api_key" && parsed.projectId ? { projectId: parsed.projectId } : {}),
      ...(parsed.kind === "api_key" && parsed.region ? { region: parsed.region } : {}),
      ...(parsed.kind === "api_key" && parsed.zeroDataRetention ? { zeroDataRetention: true } : {}),
      ...(parsed.models ? { modelSettings: parsed.models } : {}),
    };
  }
  const compatibleCredential = {
    ...credential,
    supportsImages: row.supportsImages ?? false,
  };
  if (!plaintext) return compatibleCredential;
  const parsed = parseModelSecret(plaintext);
  if (parsed.kind !== "openai_compatible") {
    return { ...compatibleCredential, authKind: modelCredentialAuthKind(parsed) };
  }
  const operatorVisionModels = openAiCompatibleVisionModelIds();
  return {
    ...compatibleCredential,
    authKind: "openai_compatible",
    supportsImages:
      parsed.visionModelIds !== undefined
        ? modelIdSupportsImages(parsed.visionModelIds, row.defaultModel)
        : compatibleCredential.supportsImages,
    baseUrl: parsed.baseUrl,
    ...endpointName(parsed.baseUrl),
    ...(parsed.apiProtocol !== undefined ? { apiProtocol: parsed.apiProtocol } : {}),
    ...(parsed.headers !== undefined ? { headerNames: Object.keys(parsed.headers) } : {}),
    reasoning: parsed.reasoning ?? false,
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.contextWindow !== undefined ? { contextWindow: parsed.contextWindow } : {}),
    cacheCapabilities: parsed.cacheCapabilities,
    ...(parsed.maxImagesPerPrompt !== undefined
      ? { maxImagesPerPrompt: parsed.maxImagesPerPrompt }
      : {}),
    ...(parsed.enabledModelIds !== undefined
      ? { enabledModelIds: enabledOpenAiCompatibleModelIds(parsed, row.defaultModel) }
      : {}),
    visionModelIds: enabledOpenAiCompatibleModelIds(parsed, row.defaultModel).filter(
      (id) =>
        connectionModelSettings(parsed, row.provider, id, row).images ??
        operatorVisionModels.has(id),
    ),
    ...(parsed.models ? { modelSettings: parsed.models } : {}),
    ...compatibleModelDefaultsDto(parsed, row),
    thinkingLevels: compatibleModelThinkingLevels(parsed, row.defaultModel ?? "custom", row),
    modelId: row.defaultModel ?? undefined,
  };
}
