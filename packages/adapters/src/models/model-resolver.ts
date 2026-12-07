import type { CredentialStore } from "@mastra/code-sdk/auth/types";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import {
  canonicalProviderId,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  usableModelId,
} from "@rakazo/contracts";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { PROVIDER_FACTORIES, providerSignIn } from "../providers/model/model-providers.js";
import type { RuntimeModelEndpoint } from "../runtime/runtime-model.js";
import type { CatalogModel } from "./catalog/model-catalog.js";
import { catalogModel, typedCatalogModel } from "./catalog/model-catalog.js";
import { defaultModelId } from "./default-model-env.js";
import { cloudflareProviderEnv } from "./endpoints/cloudflare-ai-gateway.js";
import { withLiveImageInput, withModelCapabilities } from "./live-model.js";
import { localModelCard } from "./local-provider.js";
import { LOCAL_PROVIDER_ID, localModelsApiKey } from "./local-provider-id.js";
import { inputModalities, openAiCompatibleVisionModelIds } from "./model-modalities.js";
import { modelProviders } from "./model-provider-registry.js";
import { createOpenAiCompatibleFetch } from "./transport/compatible-fetch.js";

// hand-rolled: HR-78 UNAPPROVED (awaiting owner approval)
/** The run names a model neither the catalog nor the connection describes. */
export class UnknownModelError extends Error {}

/** The AI SDK package for each protocol a compatible connection can choose. */
const COMPATIBLE_APIS = {
  "chat-completions": "@ai-sdk/openai-compatible",
  responses: "@ai-sdk/openai",
  "anthropic-messages": "@ai-sdk/anthropic",
} as const;

/** A user's compatible server's model, as the connection describes it. */
export function compatibleModelCard(config: AgentRunModel, modelId: string): CatalogModel {
  return {
    id: modelId,
    name: modelId,
    api: COMPATIBLE_APIS[config.apiProtocol ?? "chat-completions"],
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
 * Resolves a run's model to the endpoint to call: the model card with the connection's limits,
 * its key, and the AI SDK model from the catalog API's provider factory.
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
  // Saved routing ids fill the catalog's templated Cloudflare host.
  const routing = Object.entries(cloudflareProviderEnv(config) ?? {});
  const model: CatalogModel = {
    ...withLiveImageInput(card, config.acceptsImages),
    ...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
    ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    baseUrl: routing.reduce(
      (url, [name, id]) => url.replaceAll(`${"$"}{${name}}`, id),
      card.baseUrl,
    ),
  };
  const factory = await PROVIDER_FACTORIES[model.api]?.load?.();
  if (!factory) throw new Error(`The ${model.api} API is not supported`);
  const apiKey =
    config.apiKey || (provider === LOCAL_PROVIDER_ID ? localModelsApiKey() : undefined);
  const headers = { ...model.headers };
  const signIn = config.oauth && providerSignIn(provider);
  if (config.oauth && !signIn)
    throw new Error(`Rakazo offers no subscription sign-in for ${provider}`);
  const signed =
    signIn && config.oauth ? await signIn.sign(config.oauth.store as CredentialStore) : undefined;
  // A user's server is reached only through the private-network guard, and gets its own headers.
  const guard =
    provider === OPENAI_COMPATIBLE_PROVIDER_ID
      ? {
          allowPrivate: config.allowPrivateEndpoint,
          customHeaders: Object.keys(config.headers ?? {}).length > 0,
        }
      : undefined;
  // Responses providers keep no copy; OpenRouter routes only to zero-retention endpoints when asked.
  const providerOptions = {
    openai: { store: false },
    ...(config.zeroDataRetention ? { openrouter: { provider: { zdr: true } } } : {}),
  };
  return {
    provider,
    modelId: model.id,
    baseUrl: model.baseUrl,
    apiKey,
    headers,
    model,
    languageModel: (fetch) =>
      wrapLanguageModel({
        model: factory(
          {
            // An empty host leaves the provider's SDK on its own default.
            baseURL: model.baseUrl || undefined,
            // code-sdk's fetch replaces the key with the sign-in's token; the SDK only needs one.
            apiKey: apiKey ?? (signed ? "signed-in" : undefined),
            headers: guard ? { ...headers, ...config.headers } : headers,
            fetch: signed
              ? signed.fetch
              : guard
                ? createOpenAiCompatibleFetch(fetch, guard)
                : fetch,
          },
          model.id,
          provider,
        ),
        middleware: [
          defaultSettingsMiddleware({ settings: { providerOptions } }),
          ...(signed?.middleware ? [signed.middleware] : []),
        ],
      }),
  };
}
