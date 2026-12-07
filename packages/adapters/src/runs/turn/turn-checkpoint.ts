import type { AgentRunModel } from "@rakazo/adapter-kit";

/** A stored checkpoint this release cannot read. */
export const UNSUPPORTED_TURN_CHECKPOINT = "Unsupported turn checkpoint";

/** Calls a resumed turn answers with the person's reply instead of running them again. */
export const ANSWERED_ON_RESUME = new Set(["ask_user", "request_takeover"]);

export interface ComputerModeSelection {
  provider: string;
  id: string;
  connectionId?: string;
  auth: "oauth" | "api-key";
  thinkingLevel?: AgentRunModel["thinkingLevel"];
}

export interface ComputerModeCheckpoint {
  version: 1;
  mode: "main" | "computer";
  main: ComputerModeSelection;
  computer: ComputerModeSelection;
}

/** Internal, versioned saved turn; never a client event payload. */
export interface TurnCheckpoint {
  version: 1;
  /** Credential-free role state; absent on legacy checkpoints. */
  computerMode?: ComputerModeCheckpoint;
  provider: string;
  model: string;
  systemPrompt: string;
  pendingToolCallId: string;
  historyMessageIds?: string[];
  /** The instructions the saved system prompt was built from; own writes resume guarding on it. */
  ownInstructionsBaseline?: string;
  /** The origins each call's results came from (see RunState.resultOrigins). */
  resultOrigins?: [executionId: string, origins: string[]][];
  /** See RunState.markedOutsideContent; absent on checkpoints that predate it. */
  markedOutsideContent?: boolean;
  /** Executor-assigned occurrences include canonical arguments and the paused call. */
  effectOccurrences?: Array<{ executionId: string; fingerprint: string; occurrence: number }>;
  /** Tool calls the turn made before it was saved; the resumed turn counts on from here. */
  toolCallCount?: number;
  /** The reply so far, saved only when the turn was handed back between steps. */
  reply?: unknown;
}

/** The saved turn; throws UNSUPPORTED_TURN_CHECKPOINT when this release cannot read it. */
export function restoreTurnCheckpoint(blob: string): TurnCheckpoint {
  const checkpoint = JSON.parse(blob) as TurnCheckpoint;
  if (
    checkpoint.version !== 1 ||
    typeof checkpoint.systemPrompt !== "string" ||
    typeof checkpoint.provider !== "string" ||
    typeof checkpoint.model !== "string" ||
    typeof checkpoint.pendingToolCallId !== "string"
  ) {
    throw new Error(UNSUPPORTED_TURN_CHECKPOINT);
  }
  return checkpoint;
}

/** The turn as it stands when a tool call paused it; a resumed turn starts from it. */
export function buildTurnCheckpoint(input: {
  pendingToolCallId: string;
  toolCallCount: number;
  provider: string;
  modelId: string;
  systemPrompt: string;
  representedHistoryIds: ReadonlySet<string>;
}): TurnCheckpoint {
  return {
    version: 1 as const,
    provider: input.provider,
    model: input.modelId,
    systemPrompt: input.systemPrompt,
    pendingToolCallId: input.pendingToolCallId,
    ...(input.toolCallCount > 0 && { toolCallCount: input.toolCallCount }),
    historyMessageIds: [...input.representedHistoryIds],
  };
}
