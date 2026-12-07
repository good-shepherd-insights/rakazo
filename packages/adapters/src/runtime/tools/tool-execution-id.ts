/**
 * The idempotency key of one tool call's effects. Its "pi-tool" prefix is the shape keys already
 * stored in the database carry, so it stays byte-for-byte the same whichever runtime runs the call.
 */
const KEY_PREFIX = "pi-tool";

export const toolExecutionId = (toolCallId: string, namespace = "main") =>
  JSON.stringify([KEY_PREFIX, namespace, toolCallId]);

/** Decodes only the exact stored key shape, never an arbitrary provider ID. */
export function parseToolExecutionId(
  executionId: string,
): { agent: string; callId: string } | undefined {
  try {
    const value: unknown = JSON.parse(executionId);
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      value[0] === KEY_PREFIX &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      typeof value[2] === "string" &&
      value[2].length > 0
    )
      return { agent: value[1], callId: value[2] };
  } catch {
    // Not a stored tool-call key: an opaque id from elsewhere.
  }
  return undefined;
}
