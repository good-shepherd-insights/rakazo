import type { AgentRunRequest, AgentToolCompletion } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";

/**
 * Reports a finished tool call to the run's audit hook. The hook runs after the call returns and
 * its failures are only logged, so it can never change the tool's result.
 */
export function reportToolCompletion(
  request: AgentRunRequest,
  call: {
    name: string;
    executionId: string;
    startedAt: number;
    result: unknown;
    failure: unknown;
    paused: boolean;
  },
): void {
  const completion: AgentToolCompletion = {
    name: call.name,
    executionId: call.executionId,
    durationMs: Math.max(0, Date.now() - call.startedAt),
    ...(call.result === undefined ? {} : { result: call.result }),
    ...(call.failure === undefined ? {} : { error: call.failure }),
    ...(call.paused ? { paused: true } : {}),
  };
  void bestEffort(
    "tool completion hook",
    Promise.resolve().then(() => request.onToolCompleted?.(completion)),
  );
}
