import {
  GatewayRegistry,
  getModelReasoningOptions,
  getProviderConfig,
  modelSupportsAttachments,
  PROVIDER_REGISTRY,
} from "@mastra/core/llm";
import { getAvailableThinkingLevelsForModel } from "@mastra/core/llm/reasoning";

/**
 * The one window onto Mastra's provider registry for code outside the runtime: what model
 * listing, the model resolver and vision checks read. Mastra keeps it current itself: a server
 * starts `GatewayRegistry`'s auto-refresh, which downloads the models.dev registry hourly (skipped
 * under `MASTRA_OFFLINE`), and Mastra's bundled copy answers until then and whenever a download
 * fails. `GatewayRegistry.getInstance().getProviders()` is a new object after each refresh.
 */
export type { ModelReasoningOption, ProviderConfig } from "@mastra/core/llm";
// primitive: GatewayRegistry
export {
  GatewayRegistry,
  getAvailableThinkingLevelsForModel,
  getModelReasoningOptions,
  getProviderConfig,
  modelSupportsAttachments,
  PROVIDER_REGISTRY,
};
