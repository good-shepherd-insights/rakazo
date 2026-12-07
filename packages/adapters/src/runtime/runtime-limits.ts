/** Bound connection establishment independently of response streaming. */
export const MODEL_CONNECT_TIMEOUT_MS = 30_000;
/** How long an agent CLI's stream may stay silent before its turn fails. */
const MODEL_STREAM_IDLE_TIMEOUT_MS = 180_000;

/**
 * Parse a configurable timeout in whole milliseconds. Invalid or blank values
 * retain the existing default. Node timers support delays up to 2^31 - 1 ms.
 */
function timeoutMsFromEnv(
  value: string | undefined,
  fallback: number,
  min: number = 1_000,
  max: number = 300_000,
): number {
  const raw = Number(value?.trim() || fallback);
  return Number.isInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}

export function modelConnectTimeoutMs(): number {
  return timeoutMsFromEnv(process.env.MODEL_CONNECT_TIMEOUT_MS, MODEL_CONNECT_TIMEOUT_MS);
}

export function modelStreamIdleTimeoutMs(): number {
  return timeoutMsFromEnv(
    process.env.MODEL_STREAM_IDLE_TIMEOUT_MS,
    MODEL_STREAM_IDLE_TIMEOUT_MS,
    0,
    2_147_483_647,
  );
}

/**
 * A reasoning model spends this same budget on its thinking, so the modest default
 * can be consumed before the reply starts. Wide enough for thinking plus an answer,
 * still far below a model card's 128k ceiling.
 */
export const REASONING_MODEL_MAX_TOKENS = 32_768;
