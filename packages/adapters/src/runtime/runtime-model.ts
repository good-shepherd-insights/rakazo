import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { JSONValue } from "ai";

/** Everything a runtime needs to call a model, independent of the runtime and the catalog. */
export interface RuntimeModelEndpoint {
  provider: string;
  modelId: string;
  apiKey?: string;
  /** The model as called: its window, what it accepts, and any reply limit to request. */
  model: RuntimeModel;
  /**
   * What the run calls, as Mastra's agent takes a model: a model router config, or the model a
   * code-sdk subscription sign-in gives. Typed where Mastra is a dependency.
   */
  router: unknown;
  /** Provider options every call of the run sends. */
  providerOptions: Record<string, Record<string, JSONValue>>;
}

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
  provider: string;
  baseUrl: string;
  headers?: Record<string, string>;
  reasoning: boolean;
  input: readonly string[];
  contextWindow: number;
  /** The reply limit to request, only where the connection or the operator sets one. */
  maxTokens?: number;
}
