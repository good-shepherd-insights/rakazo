/** What the model is told when a tool call hands the turn to the person, or cannot run. */
export const ASK_USER_WAITING_REPLY = "Waiting for the user's choice.";
export const TAKEOVER_REQUESTED_REPLY = "Takeover requested.";

/** Why a takeover call asks for the screen, falling back to a plain request. */
export const takeoverReason = (args: Record<string, unknown>) =>
  String(args.reason ?? "I need you on the screen.");

export const missingExecutorReply = (toolName: string) =>
  `${toolName} is unavailable without an executor.`;

/** A call in a reply that ran out of output room is not run: its arguments may be cut off. */
export const toolCallCutReply = (toolName: string) =>
  `Tool call "${toolName}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;
