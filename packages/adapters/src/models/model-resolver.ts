import type { CredentialStore } from "@mastra/code-sdk/auth/types";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import {
  canonicalProviderId,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  usableModelId,
} from "@rakazo/contracts";
import { signedModel } from "../providers/model/model-providers.js";
import type { RuntimeModelEndpoint } from "../runtime/runtime-model.js";
import type { CatalogModel } from "./catalog/model-catalog.js";
import { catalogModel, typedCatalogModel } from "./catalog/model-catalog.js";
import { defaultModelId } from "./default-model-env.js";
import { withLiveImageInput, withModelCapabilities } from "./live-model.js";
import { localModelCard } from "./local-provider.js";
import { LOCAL_PROVIDER_ID, localModelsApiKey } from "./local-provider-id.js";
import { inputModalities, openAiCompatibleVisionModelIds } from "./model-modalities.js";
import { modelProviders } from "./model-provider-registry.js";

// hand-rolled: HR-78 UNAPPROVED (awaiting owner approval)
/** The run names a model neither the catalog nor the connection describes. */
export class UnknownModelError extends Error {}

/** A user's compatible server's model, as the connection describes it. */
export function compatibleModelCard(config: AgentRunModel, modelId: string): CatalogModel {
  return {
    id: modelId,
    name: modelId,
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    baseUrl: normalizeOpenAiCompatibleBaseUrl(config.baseUrl ?? ""),
    reasoning: config.reasoning ?? false,
    input: inputModalities(config.acceptsImages ?? openAiCompatibleVisionModelIds().has(modelId)),
    contextWindow: config.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
  };
}

/**
 * The model card a run calls: the connection's, the local server's, the listed one, or the
 * provider's for an id the person typed, with the image input and thinking saved for it.
 */
function runCard(config: AgentRunModel, provider: string, modelId: string) {
  if (provider === OPENAI_COMPATIBLE_PROVIDER_ID) return compatibleModelCard(config, modelId);
  if (provider === LOCAL_PROVIDER_ID) return localModelCard(modelId);
  const listed = catalogModel(provider, modelId);
  if (listed) return listed;
  const typed = typedCatalogModel(provider, modelId);
  return typed && withModelCapabilities(typed, config);
}

/**
 * Resolves a run's model to what Mastra's model router calls: `provider/model` with the run's
 * key (a user's or the local server also its host), or code-sdk's model for a sign-in.
 */
export async function modelEndpoint(config: AgentRunModel): Promise<RuntimeModelEndpoint> {
  const provider = canonicalProviderId(
    config.provider === "scripted" ? "openrouter" : config.provider,
  );
  const requested =
    config.id === "scripted"
      ? defaultModelId() || modelProviders.openrouter.deployment.defaultModel
      : config.id;
  const modelId = usableModelId(requested) ?? "";
  const card = runCard(config, provider, modelId);
  if (!card) throw new UnknownModelError(`Unknown model ${provider}/${modelId}`);
  const apiKey =
    config.apiKey || (provider === LOCAL_PROVIDER_ID ? localModelsApiKey() : undefined);
  const ownServer = provider === OPENAI_COMPATIBLE_PROVIDER_ID || provider === LOCAL_PROVIDER_ID;
  return {
    provider,
    modelId,
    apiKey,
    model: {
      ...withLiveImageInput(card, config.acceptsImages),
      ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
      ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    },
    router: config.oauth
      ? await signedModel(provider, modelId, config.oauth.store as CredentialStore)
      : {
          id: `${provider}/${modelId}`,
          apiKey,
          ...(ownServer ? { url: card.baseUrl, headers: config.headers } : {}),
          ...(config.apiProtocol === "responses" ? { api: "responses" as const } : {}),
        },
    // Responses providers keep no copy; OpenRouter routes only to zero-retention endpoints when asked.
    providerOptions: {
      openai: { store: false },
      ...(config.zeroDataRetention ? { openrouter: { provider: { zdr: true } } } : {}),
    },
  };
}
