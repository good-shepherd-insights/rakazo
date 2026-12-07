import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { ModelApiProtocol } from "@rakazo/contracts";
import type { LanguageModel } from "ai";

/** Everything a runtime needs to call a model, independent of the runtime and the catalog. */
export interface RuntimeModelEndpoint {
  provider: string;
  modelId: string;
  /** The standard protocol the call speaks; absent when the provider's own API carries it. */
  protocol?: ModelApiProtocol;
  baseUrl: string;
  apiKey?: string;
  headers: Record<string, string>;
  /** The model as called: its window, what it accepts, and any reply limit to request. */
  model: RuntimeModel;
  /**
   * The AI SDK model, built by the provider's own folder when the endpoint was resolved; absent
   * where only the protocol, base URL and key describe the call.
   */
  languageModel?: (fetch?: typeof globalThis.fetch, call?: ModelCall) => LanguageModelV4;
}

/** What one run's model calls share: the conversation's session and the user it runs for. */
export interface ModelCall {
  /** For prompt cache keys and provider session affinity. */
  sessionId?: string;
  /** Sent where the provider takes an end-user id, such as OpenRouter. */
  userId?: string;
}

/** An AI SDK model of the version the runtimes call. */
export type LanguageModelV4 = Extract<LanguageModel, { specificationVersion: "v4" }>;

/** Resolves a run's configured model to the endpoint to call. */
export type RuntimeModelResolver = (
  model: AgentRunModel,
  signal?: AbortSignal,
) => Promise<RuntimeModelEndpoint>;

/**
 * What Rakazo reads about a model from a runtime's catalog: who serves it over which protocol,
 * its limits and what it accepts. Each runtime's own model objects carry at least
 * these fields.
 */
export interface RuntimeModel {
  id: string;
  name: string;
  /** The wire protocol, as the runtime's catalog names it. */
  api: string;
  provider: string;
  baseUrl: string;
  headers?: Record<string, string>;
  reasoning: boolean;
  input: readonly string[];
  contextWindow: number;
  /** The reply limit to request, only where the connection or the operator sets one. */
  maxTokens?: number;
}
