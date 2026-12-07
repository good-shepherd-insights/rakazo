import type { AgentRunModel } from "@rakazo/adapter-kit";
import { MODEL_REQUEST_LIMIT_ERROR, normalizeRunError } from "@rakazo/core";
import { APICallError } from "ai";
import { runtimeModel } from "../runtime/agent-runtime-factory.js";
import { MODEL_CONNECT_CHECK_REQUEST } from "./model-connect-check.prompt.js";
import { modelEndpoint, UnknownModelError } from "./model-resolver.js";

/** Long enough for a cold provider to answer headers, short enough to keep Connect snappy. */
export const MODEL_CONNECT_CHECK_TIMEOUT_MS = 15_000;

/**
 * The check stops at the first accepted response, but providers reserve credit against the
 * requested output ceiling, so keep it small: a key funded for real runs must pass.
 */
const MODEL_CONNECT_CHECK_MAX_TOKENS = 1024;

/**
 * Failures that every run on this key and model would hit too. Rate limits, outages, and
 * timeouts are left to the run, so a slow or busy provider never blocks a connection.
 */
const BLOCKING_KINDS = new Set(["auth", "access", "model", "key", "credit", "spending"]);

/**
 * Send one minimal agent request and stop as soon as the provider accepts it, so a key without
 * credit, an app-only free tier, a retired model, or one without tool support is refused at
 * connect with the reason runs would show. Anything inconclusive passes.
 */
export async function verifyModelServesAgents(
  config: Pick<
    AgentRunModel,
    "provider" | "id" | "apiKey" | "accountId" | "gatewayId" | "projectId" | "region" | "maxTokens"
  >,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  let endpoint: Awaited<ReturnType<typeof modelEndpoint>>;
  try {
    endpoint = await modelEndpoint(config);
  } catch (error) {
    // A model the catalog does not list is checked by its first run instead.
    if (error instanceof UnknownModelError) return;
    throw error;
  }
  if (!endpoint.apiKey) return;
  const signal = AbortSignal.any([
    AbortSignal.timeout(MODEL_CONNECT_CHECK_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ]);
  const ceiling = Math.min(MODEL_CONNECT_CHECK_MAX_TOKENS, endpoint.model.maxTokens ?? Infinity);
  try {
    // A stream is returned once the provider accepted the request; the check needs no more.
    const model = await runtimeModel(endpoint);
    const { stream } = await model.doStream({
      ...MODEL_CONNECT_CHECK_REQUEST,
      maxOutputTokens: ceiling,
      abortSignal: signal,
    });
    await stream.cancel();
  } catch (error) {
    options.signal?.throwIfAborted();
    // No provider answer at all (a network error or the check's timeout): the run tells.
    if (!APICallError.isInstance(error) || error.statusCode === undefined) return;
    const failure = normalizeRunError(
      `${error.statusCode ?? ""} ${error.responseBody ?? error.message}`,
    );
    if (failure.kind === "context") throw new Error(MODEL_REQUEST_LIMIT_ERROR);
    if (failure.kind && BLOCKING_KINDS.has(failure.kind)) throw new Error(failure.summary);
  }
}
