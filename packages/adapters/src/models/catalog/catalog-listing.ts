import type {
  CompatibleEndpointPreset,
  ModelCatalogEntry,
  ModelOAuthSignInMode,
  ModelRoutingField,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  canonicalProviderId,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  trimEndChars,
} from "@rakazo/contracts";
import { supportedThinkingLevels } from "../../runtime/thinking-levels.js";
import {
  COMPATIBLE_ENDPOINT_PRESETS,
  compatibleEndpointPresetsFor,
} from "../compatible-endpoint-presets.js";
import { defaultModelId, defaultModelProvider } from "../default-model-env.js";
import { cloudflareRoutingFields } from "../endpoints/cloudflare-ai-gateway.js";
import { localModelCard } from "../local-provider.js";
import { LOCAL_PROVIDER_ID, localModelIds } from "../local-provider-id.js";
import { openAiCompatibleVisionModelIds } from "../model-modalities.js";
import { modelProviderAllowed, modelProviderAllowlist } from "../model-provider-allowlist.js";
import { modelProviderDefinition } from "../model-provider-registry.js";
import { isRetiredProvider } from "../retired-providers.js";
import { CHATGPT_OAUTH_PROVIDER } from "../sign-in/sign-in-session.js";
import type { CatalogModel, CatalogProvider } from "./model-catalog.js";
import { catalogProviders } from "./model-catalog.js";

// hand-rolled: HR-104 UNAPPROVED (awaiting owner approval)
export type CatalogAuth = "api-key" | "oauth" | "both";

/** A model as pickers list it: who serves it, how one signs in, and what the model can do. */
export type CatalogListing = {
  recommended?: boolean;
  provider: string;
  providerName: string;
  subscriptionName?: string;
  subscriptionNameId?: string;
  id: string;
  label: string;
  auth: CatalogAuth;
  oauthLabel?: string;
  authHint?: string;
  subscription: boolean;
  signIn?: ModelOAuthSignInMode;
  signInSetup?: ModelCatalogEntry["signInSetup"];
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  defaultCapabilities?: { images?: boolean; reasoning?: boolean; thinkingLevels?: ThinkingLevel[] };
  /** The model reads images. Left out where a connection setting decides it. */
  images?: boolean;
  /** The model card's context window and output ceiling. */
  contextWindow?: number;
  maxTokens?: number;
  placeholder?: boolean;
  routingFields?: ModelRoutingField[];
  dataRetentionControl?: true;
  endpointPresets?: CompatibleEndpointPreset[];
  live?: true;
};

/** The stand-in model of a provider whose model id people type; they enter the real id. */
export const COMPATIBLE_PLACEHOLDER_ID = "custom";
const TYPED_MODEL_LABEL = "Custom model id";

export function isRecommendedCatalogModel(provider: string, id: string): boolean {
  return modelProviderDefinition(canonicalProviderId(provider))?.recommendedModel === id;
}

/**
 * Whether an agent run can use this model, judged by its id. Pickers leave the rest out so a new
 * user cannot choose a model whose every run fails; saved choices keep working and stay visible.
 */
export function modelIdServesAgents(entry: { provider: string; id: string }): boolean {
  // OpenRouter's `:batch` variants only exist on its batch endpoint, never on chat completions.
  if (entry.id.endsWith(":batch")) return false;
  // OpenCode's free tier answers only its own app.
  if (canonicalProviderId(entry.provider) === "opencode" && entry.id.endsWith("-free"))
    return false;
  return !modelProviderDefinition(canonicalProviderId(entry.provider))?.unservedModels?.includes(
    entry.id,
  );
}

/** A listed model agents cannot run, judged by its id. */
export function hiddenListedModel(entry: { provider: string; id: string }): boolean {
  return !modelIdServesAgents(entry);
}

/** Drop models agents cannot run, keeping any `provider:id` the account has already saved. */
export function offeredListing<T extends { provider: string; id: string }>(
  entries: readonly T[],
  saved: ReadonlySet<string> = new Set(),
): T[] {
  return entries.filter(
    (entry) => !hiddenListedModel(entry) || saved.has(`${entry.provider}:${entry.id}`),
  );
}

/**
 * Trailing upstream "latest" marker: "Claude Opus 4.5 (latest)", "Gemini Flash Latest",
 * "foo-latest", or an alias parenthetical like "Qwen Max Latest (Qwen3.8 Max)".
 */
const LATEST_MARKER = /\blatest\b\s*(?:\)\s*)?(?:\([^)]*\)\s*)?$/i;

/** Where the marker starts, with the spaces, brackets and dashes before it, or -1. */
function latestMarkerStart(label: string): number {
  const match = LATEST_MARKER.exec(label);
  if (!match) return -1;
  let start = match.index;
  while (start > 0 && /[\s(/-]/.test(label[start - 1]!)) start--;
  return start;
}

/**
 * Upstream marks auto-updating alias ids with a trailing "latest". That is an alias marker, not a
 * recency claim, so it lands on families like Claude Opus 4.5 while the actually newest models
 * (Claude Opus 5, Claude Fable 5) carry no marker at all. Read straight off a picker it says the
 * opposite of the truth, so state what the id really does instead.
 */
export function catalogModelLabel(
  id: string,
  name?: string,
  providerModelIds: readonly string[] = [],
): string {
  const label = name || id;
  const marker = latestMarkerStart(label);
  if (marker < 0) return label;
  const base = label.slice(0, marker).trim();
  if (!base) return label;
  return isAliasModelId(id, providerModelIds) ? `${base} (auto-updates)` : base;
}

/**
 * An alias id either ends in `latest` or is the undated prefix of a dated sibling. The suffix has
 * to be a bare date of 4-8 digits (`-2508`, `-260401`, `-20251001`). A variant like `-preview` or
 * `-fast` is its own pinned model, not a snapshot of this one.
 */
function isAliasModelId(id: string, providerModelIds: readonly string[]): boolean {
  if (/[-/]latest$/i.test(id)) return true;
  return providerModelIds.some(
    (other) => other.startsWith(`${id}-`) && /^\d{4,8}$/.test(other.slice(id.length + 1)),
  );
}

/** The local server's models, when the host names any. */
function localProvider(): CatalogProvider | undefined {
  const ids = localModelIds();
  if (!ids.length) return undefined;
  const models = ids.map(localModelCard);
  return {
    id: LOCAL_PROVIDER_ID,
    name: "Local (Ollama / LM Studio)",
    baseUrl: models[0]!.baseUrl,
    models,
  };
}

/** The user-configured provider's placeholder, and the ids the host declared it sees images for. */
function compatibleProvider(): CatalogProvider {
  const visionIds = openAiCompatibleVisionModelIds();
  const model = (id: string, name = id): CatalogModel => ({
    id,
    name,
    api: "@ai-sdk/openai-compatible",
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    baseUrl: "",
    reasoning: false,
    input: visionIds.has(id) ? ["text", "image"] : ["text"],
    contextWindow: 0,
  });
  return {
    id: OPENAI_COMPATIBLE_PROVIDER_ID,
    name: "OpenAI-compatible",
    baseUrl: "",
    models: [
      model(COMPATIBLE_PLACEHOLDER_ID, TYPED_MODEL_LABEL),
      ...[...visionIds].filter((id) => id !== COMPATIBLE_PLACEHOLDER_ID).map((id) => model(id)),
    ],
  };
}

/**
 * The provider's models; one Mastra lists no models for gets a placeholder row besides any it
 * recommends: the provider is still offered, and a person types the model id.
 */
function providerListings(provider: CatalogProvider): CatalogListing[] {
  const definition = modelProviderDefinition(provider.id);
  const signIn = definition?.signIn;
  const compatible = provider.id === OPENAI_COMPATIBLE_PROVIDER_ID;
  const routingFields = definition?.routingFields ?? cloudflareRoutingFields(provider.id);
  const modelIds = provider.models.map((model) => model.id);
  const placeholder = { id: COMPATIBLE_PLACEHOLDER_ID, name: TYPED_MODEL_LABEL, input: ["text"] };
  const models = provider.typed
    ? [...provider.models, { ...placeholder, reasoning: false }]
    : provider.models;
  return models.map((model) => ({
    provider: provider.id,
    providerName: definition?.displayName ?? provider.name,
    subscriptionName: definition?.subscriptionName,
    subscriptionNameId: definition?.subscriptionNameId,
    id: model.id,
    recommended: isRecommendedCatalogModel(provider.id, model.id),
    label: catalogModelLabel(model.id, model.name === model.id ? undefined : model.name, modelIds),
    // A sign-in Rakazo offers; Codex has no API key.
    auth: !signIn ? "api-key" : provider.id === CHATGPT_OAUTH_PROVIDER ? "oauth" : "both",
    oauthLabel: signIn?.loginLabel,
    authHint: compatible ? "Custom server" : signIn?.hint,
    subscription: Boolean(signIn),
    signIn: signIn?.mode,
    signInSetup: signIn?.setup,
    reasoning: model.reasoning,
    thinkingLevels: supportedThinkingLevels(model),
    // Compatibility metadata does not prove a model is served by a user's endpoint. Keep each
    // custom connection scoped to its entered model id; its image support is the connection's own
    // setting, not the catalog's.
    ...(compatible ? { endpointPresets: COMPATIBLE_ENDPOINT_PRESETS } : {}),
    ...(compatible || model.id === COMPATIBLE_PLACEHOLDER_ID
      ? { placeholder: true }
      : {
          images: model.input.includes("image"),
          ...("contextWindow" in model ? { contextWindow: model.contextWindow } : {}),
        }),
    ...(routingFields ? { routingFields } : {}),
    ...(definition?.dataRetentionControl ? { dataRetentionControl: true as const } : {}),
  }));
}

/** A configured OpenRouter default newer than the catalog, listed first. */
function configuredDefault(): CatalogListing | undefined {
  const id = defaultModelId();
  const provider = defaultModelProvider();
  const openRouter = catalogProviders().get("openrouter");
  if (provider !== "openrouter" || !id || openRouter?.models.some((model) => model.id === id))
    return undefined;
  return {
    provider: "openrouter",
    providerName: "OpenRouter",
    id,
    label: catalogModelLabel(id),
    auth: "api-key",
    subscription: false,
    reasoning: true,
    thinkingLevels: ["off", "minimal", "low", "medium", "high"],
    ...(modelProviderDefinition("openrouter")?.dataRetentionControl
      ? { dataRetentionControl: true as const }
      : {}),
  };
}

let listing:
  | { providers: ReadonlyMap<string, CatalogProvider>; entries: CatalogListing[] }
  | undefined;
/** The last filtered view and what it was filtered for: one entry, so it cannot grow. */
let filtered: { key: string; entries: CatalogListing[] } | undefined;

function buildListing(): CatalogListing[] {
  const local = localProvider();
  const providers = [
    ...catalogProviders().values(),
    ...(local ? [local] : []),
    compatibleProvider(),
  ];
  const configured = configuredDefault();
  return [...(configured ? [configured] : []), ...providers.flatMap(providerListings)];
}

/**
 * Every model the deployment lists, from Mastra's provider registry and the host's own servers,
 * narrowed to the providers its allowlist and runtime offer. Built on first use, after the entry
 * point has loaded the environment, and again when the registry downloads a newer version.
 */
export function listModelCatalog(): CatalogListing[] {
  const providers = catalogProviders();
  if (listing?.providers !== providers) {
    listing = { providers, entries: buildListing() };
    filtered = undefined;
  }
  const allowlist = modelProviderAllowlist();
  const key = `${process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST?.trim() ?? ""}|${process.env.AGENT_RUNTIME ?? ""}`;
  if (filtered?.key === key) return filtered.entries;
  const entries = listing.entries.flatMap((entry) => {
    if (!modelProviderAllowed(allowlist, entry.provider) || isRetiredProvider(entry.provider))
      return [];
    return entry.endpointPresets && allowlist !== null
      ? [{ ...entry, endpointPresets: compatibleEndpointPresetsFor(allowlist) }]
      : [entry];
  });
  filtered = { key, entries };
  return entries;
}

/** Whether `url` is one the catalog itself uses for this provider. */
export function isCatalogProviderBaseUrl(provider: string, url: string): boolean {
  const id = canonicalProviderId(provider);
  const models =
    id === LOCAL_PROVIDER_ID ? localProvider()?.models : catalogProviders().get(id)?.models;
  const wanted = trimEndChars(url.trim(), "/");
  return Boolean(
    models?.some((model) => model.baseUrl && trimEndChars(model.baseUrl.trim(), "/") === wanted),
  );
}

/** The scripted runtime's model, for local verification. */
export const scriptedCatalogEntry: CatalogListing = {
  provider: "scripted",
  providerName: "Scripted",
  id: "scripted",
  label: "Scripted runtime (local verification)",
  auth: "api-key",
  subscription: false,
};

/** The name pickers show for a listed provider. */
export function listedProviderName(provider: string): string | undefined {
  return listModelCatalog().find((entry) => entry.provider === provider)?.providerName;
}
