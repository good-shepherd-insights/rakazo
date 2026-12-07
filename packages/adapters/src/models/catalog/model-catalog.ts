import { getOAuthProvider } from "@mastra/code-sdk/auth/storage";
import type { ThinkingLevel } from "@rakazo/contracts";
import { DEFAULT_MODEL_CONTEXT_WINDOW, ThinkingLevelSchema } from "@rakazo/contracts";
import type { ProviderConfig } from "../../providers/agent-runtime/mastra/mastra-model-registry.js";
import {
  GatewayRegistry,
  getModelReasoningOptions,
  modelSupportsAttachments,
} from "../../providers/agent-runtime/mastra/mastra-model-registry.js";
import { SIGNED_IN_PROVIDERS } from "../../providers/model/model-providers.js";
import type { RuntimeModel } from "../../runtime/runtime-model.js";
import { isChatModelId } from "../live-model.js";
import { modelProviderDefinition } from "../model-provider-registry.js";

/** A model as Rakazo lists it from Mastra's registry: how to call it and what it reads. */
export interface CatalogModel extends RuntimeModel {
  /** The levels a run may think at, lowest first. */
  thinkingLevels?: ThinkingLevel[];
}

/** A provider Rakazo offers: its name, default host and the models Mastra lists for it. */
export interface CatalogProvider {
  id: string;
  name: string;
  baseUrl: string;
  models: readonly CatalogModel[];
  /** Mastra lists no models for it: a person types the model id. */
  typed?: true;
}

/**
 * What Mastra's reasoning data says a model does: it reasons when the data lists a control, at
 * the effort values it names (off only where it can be turned off: a toggle or "none").
 */
function thinking(vendor: string, modelId: string) {
  const options = getModelReasoningOptions(`${vendor}/${modelId}`) ?? [];
  const efforts = options.flatMap((option) => (option.type === "effort" ? option.values : []));
  const off = efforts.includes("none") || options.some((option) => option.type === "toggle");
  const levels = ThinkingLevelSchema.options.filter((level) =>
    level === "off" ? off : efforts.includes(level),
  );
  return { reasoning: options.length > 0, ...(efforts.length ? { thinkingLevels: levels } : {}) };
}

/** The card for `modelId` at a provider: its host and what it reads and how it thinks, from Mastra's data. */
function modelCard(id: string, listed: ProviderConfig | undefined, modelId: string): CatalogModel {
  return {
    id: modelId,
    name: modelId,
    provider: id,
    baseUrl: listed?.modelOverrides?.[modelId]?.api ?? listed?.url ?? "",
    ...thinking(id, modelId),
    input: modelSupportsAttachments(`${id}/${modelId}`) ? ["text", "image"] : ["text"],
    // Mastra's registry has no context windows: a connection sets its own, else the default.
    contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
  };
}

/** The catalog built from one copy of Mastra's registry: replaced whole when Mastra refreshes it. */
let built: { registry: object; providers: Map<string, CatalogProvider> } | undefined;

/**
 * Every provider Rakazo can call, by Mastra's id: each in Mastra's registry, and each subscription
 * sign-in it does not list, whose model ids a person types.
 */
export function catalogProviders(): ReadonlyMap<string, CatalogProvider> {
  // A new object after each of Mastra's refreshes, so the catalog follows its current registry.
  const registry = GatewayRegistry.getInstance().getProviders();
  if (built?.registry === registry) return built.providers;
  const ids = new Set([...Object.keys(registry), ...SIGNED_IN_PROVIDERS]);
  const providers = new Map<string, CatalogProvider>();
  for (const id of ids) {
    const listed = registry[id];
    const recommended = modelProviderDefinition(id)?.recommendedModel;
    const modelIds = listed
      ? listed.models.filter(isChatModelId)
      : recommended
        ? [recommended]
        : [];
    providers.set(id, {
      id,
      // A sign-in provider Mastra's registry does not list is named by code-sdk's sign-in.
      name: listed?.name ?? getOAuthProvider(id)?.name ?? id,
      baseUrl: modelCard(id, listed, "").baseUrl,
      models: modelIds.map((modelId) => modelCard(id, listed, modelId)),
      ...(listed ? {} : { typed: true as const }),
    });
  }
  built = { registry, providers };
  return providers;
}

/** The listed model with this id at this provider. */
export function catalogModel(provider: string, id: string): CatalogModel | undefined {
  return catalogProviders()
    .get(provider)
    ?.models.find((model) => model.id === id);
}

/**
 * The card for a model id a person typed at a provider Rakazo can call, from Mastra's data for
 * it (a gateway id such as `vendor/model` is answered from the vendor's data). Undefined for a
 * provider Rakazo cannot call or an id no chat model has.
 */
export function typedCatalogModel(provider: string, id: string): CatalogModel | undefined {
  if (!catalogProviders().has(provider) || !isChatModelId(id)) return undefined;
  return modelCard(provider, GatewayRegistry.getInstance().getProviders()[provider], id);
}
