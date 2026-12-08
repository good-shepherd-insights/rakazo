import type { ModelCatalogEntry, ThinkingLevel } from "@rakazo/contracts";
import { canonicalProviderId, DEFAULT_THINKING_LEVEL } from "@rakazo/contracts";
import { clampCatalogThinkingLevel } from "./model-providers.js";

/** The catalog's entry for a model, matching provider aliases the way runs do. */
export function catalogEntryFor<T extends Pick<ModelCatalogEntry, "provider" | "id">>(
  catalog: readonly T[],
  provider: string,
  modelId: string,
): T | undefined {
  return catalog.find(
    (entry) =>
      canonicalProviderId(entry.provider) === canonicalProviderId(provider) && entry.id === modelId,
  );
}

/** The efforts a model offers: the catalog's. */
export function modelThinkingLevels(
  entry: Pick<ModelCatalogEntry, "thinkingLevels"> | undefined,
): ThinkingLevel[] {
  return entry?.thinkingLevels ?? [];
}

/**
 * The level a model thinks at when no chat, bot or role picks one, moved to the nearest of
 * `levels` when given, as the runtime does.
 */
export function modelDefaultThinkingLevel(levels?: readonly ThinkingLevel[]): ThinkingLevel {
  return (
    (clampCatalogThinkingLevel(DEFAULT_THINKING_LEVEL, levels) as ThinkingLevel | null) ??
    DEFAULT_THINKING_LEVEL
  );
}
