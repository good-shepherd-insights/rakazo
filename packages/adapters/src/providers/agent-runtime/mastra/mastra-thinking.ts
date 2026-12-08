import { getModelReasoningOptions } from "@mastra/core/llm";
import { runThinkingLevel, thinkingProviderOptions } from "@mastra/core/llm/reasoning";
import { deepMerge } from "@mastra/core/utils";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { DEFAULT_THINKING_LEVEL } from "@rakazo/contracts";

// hand-rolled: HR-48 UNAPPROVED (awaiting owner approval)
/**
 * A run's provider options: Responses providers keep no copy, and Mastra's options for the
 * requested thinking level, which Mastra clamps to what the model accepts.
 */
export function runProviderOptions(model: AgentRunModel) {
  const id = `${model.provider}/${model.id}`;
  const level = runThinkingLevel(
    id,
    model.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    getModelReasoningOptions(id),
  );
  return deepMerge({ openai: { store: false } }, thinkingProviderOptions(id, level) ?? {});
}
