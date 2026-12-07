import { normalizeOpenAiCompatibleBaseUrl, ThinkingLevelSchema } from "@rakazo/contracts";
import type { CatalogModel } from "./catalog/model-catalog.js";
import { LOCAL_PROVIDER_ID } from "./local-provider-id.js";
import { declaredVisionModelIds, inputModalities } from "./model-modalities.js";

/** Model ids the local server serves with vision, declared by the operator. */
export const LOCAL_VISION_MODELS_ENV = "RAKAZO_LOCAL_VISION_MODELS";

export function localVisionModelIds(): ReadonlySet<string> {
  return declaredVisionModelIds(LOCAL_VISION_MODELS_ENV);
}

/** Model ids the local server serves with OpenAI-style `reasoning_effort`, declared by the operator. */
export const LOCAL_REASONING_MODELS_ENV = "RAKAZO_LOCAL_REASONING_MODELS";

const DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
export const DEFAULT_CONTEXT_WINDOW = 32_768;

export function localBaseUrl(): string {
  const value = process.env.RAKAZO_LOCAL_MODELS_URL?.trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("RAKAZO_LOCAL_MODELS_URL must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("RAKAZO_LOCAL_MODELS_URL must be an absolute HTTP(S) URL");
  }
  if (url.username || url.password) {
    throw new Error(
      "RAKAZO_LOCAL_MODELS_URL must not contain credentials; set RAKAZO_LOCAL_MODELS_API_KEY instead",
    );
  }
  return normalizeOpenAiCompatibleBaseUrl(value);
}

/** Throws instead of `Number(x) || default`, which would swallow a typo or accept a negative window. */
export function tokenLimit(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, received "${raw}"`);
  }
  return value;
}

/** The operator's local model as the catalog describes it, from the host's settings. */
export function localModelCard(modelId: string): CatalogModel {
  const reasoning = declaredVisionModelIds(LOCAL_REASONING_MODELS_ENV).has(modelId);
  return {
    id: modelId,
    name: modelId,
    api: "@ai-sdk/openai-compatible",
    provider: LOCAL_PROVIDER_ID,
    baseUrl: localBaseUrl(),
    reasoning,
    // A server that reasons takes OpenAI's `reasoning_effort`, every level of it.
    ...(reasoning ? { thinkingLevels: [...ThinkingLevelSchema.options] } : {}),
    input: inputModalities(localVisionModelIds().has(modelId)),
    contextWindow: tokenLimit("RAKAZO_LOCAL_CONTEXT_WINDOW", DEFAULT_CONTEXT_WINDOW),
    // The server's own reply limit, sent only where the operator set one.
    ...(process.env.RAKAZO_LOCAL_MAX_TOKENS?.trim()
      ? { maxTokens: tokenLimit("RAKAZO_LOCAL_MAX_TOKENS", 1) }
      : {}),
  };
}
