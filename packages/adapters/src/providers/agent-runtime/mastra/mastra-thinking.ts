import type { ThinkingLevel } from "@rakazo/contracts";
import type { CatalogModel } from "../../../models/catalog/model-catalog.js";
import type { RuntimeModelEndpoint } from "../../../runtime/runtime-model.js";
import { thinkingLevelFor } from "../../../runtime/thinking-levels.js";

// hand-rolled: HR-48 UNAPPROVED (awaiting owner approval)
/**
 * A run's Mastra `modelSettings`: the reply limit only where the connection or the operator set
 * one (otherwise the provider's SDK fills its own), and the configuration's thinking level
 * (clamped to the model's) as the AI SDK `reasoning` option, which each provider SDK maps for its
 * models. The level off sends none, so the model's own default applies.
 */
export function runSettings(endpoint: RuntimeModelEndpoint, requested?: ThinkingLevel | null) {
  const model = endpoint.model as CatalogModel;
  const level = thinkingLevelFor(model, requested);
  return {
    ...(model.maxTokens !== undefined ? { maxOutputTokens: model.maxTokens } : {}),
    reasoning: level === "off" ? undefined : level,
  };
}
