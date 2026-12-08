import { canonicalProviderId } from "@rakazo/contracts";

/** Providers whose models Rakazo no longer offers: their connections need replacing. */
export const RETIRED_MODEL_PROVIDERS: ReadonlySet<string> = new Set([
  "radius",
  "typesafe",
  // Mastra's model router takes no per-connection host ids or cloud credentials for these.
  "azure",
  "google-vertex",
  "amazon-bedrock",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
]);

/** Whether Rakazo no longer offers the provider's models. */
export function isRetiredProvider(provider: string): boolean {
  return RETIRED_MODEL_PROVIDERS.has(canonicalProviderId(provider));
}
