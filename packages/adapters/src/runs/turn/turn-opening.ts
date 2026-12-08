import type { AgentRunRequest, AgentSteeringMessage } from "@rakazo/adapter-kit";
import { releaseToolCallBudget, toolCallBudgetFor } from "../../runtime/tools/tool-host.js";
import { restoreTurnCheckpoint } from "./turn-checkpoint.js";

// hand-rolled: HR-28 UNAPPROVED (awaiting owner approval)
/**
 * Opens a run's turn: the saved turn it resumes, if any; the tool-call budget, counting on from
 * that turn; and the messages that arrived while the run started. A turn that fails to open lets
 * its budget go, unless the run was stopped and resumes.
 */
export async function openTurn(request: AgentRunRequest, signal: AbortSignal) {
  const saved = request.turnCheckpoint ? restoreTurnCheckpoint(request.turnCheckpoint) : undefined;
  const budget = toolCallBudgetFor(request.runId, savedCount(saved?.toolCallCount));
  try {
    const steering = (await request.claimSteering?.([])) ?? [];
    // A turn saved before it kept these leaves them unset.
    const representedHistoryIds = saved
      ? saved.historyMessageIds
      : openingHistoryIds(request, steering);
    return { saved, budget, steering, representedHistoryIds };
  } catch (error) {
    releaseToolCallBudget(request.runId, signal.aborted && !budget.exceeded);
    throw error;
  }
}

/** A saved turn's tool-call count, which a stored turn may lack. */
const savedCount = (count: unknown) => (typeof count === "number" ? count : 0);

/**
 * The history messages a new turn stands for: all of its history, its own message and those
 * that arrived while it started (a steering continuation's source is also one of them).
 */
function openingHistoryIds(request: AgentRunRequest, steering: readonly AgentSteeringMessage[]) {
  return [
    ...request.history.flatMap((message) => (message.id ? [message.id] : [])),
    ...(request.sourceMessageId ? [request.sourceMessageId] : []),
    ...steering.map((item) => item.messageId),
  ];
}
