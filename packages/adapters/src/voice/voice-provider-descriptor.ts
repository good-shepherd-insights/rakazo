import type { VoiceProvider } from "@rakazo/adapter-kit";
import type { VoiceCatalogEntry } from "@rakazo/contracts";

/** One voice provider: everything the factory, the catalog Settings reads, and tests read about it. */
export interface VoiceProviderDefinition {
  /** What Settings shows and what the connection form needs; the id is the registry key. */
  catalog: Omit<VoiceCatalogEntry, "id">;
  /** Whether this server can run it at all; without it the id is unknown here. */
  available?(): boolean;
  /** A fixed synthesis model when the endpoint has no model selector. */
  synthesisModel?: string;
  /** A fixed recognition model when the deployment supports one model. */
  transcriptionModel?: string;
  create(): VoiceProvider;
}
