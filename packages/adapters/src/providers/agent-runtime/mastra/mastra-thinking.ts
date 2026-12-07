import type { ThinkingLevelSetting } from "@mastra/core/llm/reasoning";
import { thinkingProviderOptions } from "@mastra/core/llm/reasoning";
import { deepMerge } from "@mastra/core/utils";
import type { ThinkingLevel } from "@rakazo/contracts";
import type { CatalogModel } from "../../../models/catalog/model-catalog.js";
import type { RuntimeModelEndpoint } from "../../../runtime/runtime-model.js";
import { thinkingLevelFor } from "../../../runtime/thinking-levels.js";

// hand-rolled: HR-48 UNAPPROVED (awaiting owner approval)
/**
 * A run's provider options: the endpoint's own, with Mastra's options for the configuration's
 * thinking level (clamped to the model's). Off sends none, so the model's own default applies.
 */
export function runProviderOptions(
  endpoint: RuntimeModelEndpoint,
  requested?: ThinkingLevel | null,
) {
  const level = thinkingLevelFor(endpoint.model as CatalogModel, requested);
  const id = `${endpoint.provider}/${endpoint.modelId}`;
  const thinking = thinkingProviderOptions(id, level as ThinkingLevelSetting);
  return deepMerge(endpoint.providerOptions, thinking ?? {});
}
