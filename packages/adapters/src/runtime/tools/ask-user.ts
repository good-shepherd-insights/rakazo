import { redactSecrets, sliceWellFormed } from "@rakazo/core";
import { MAX_APPROVAL_DETAIL_LENGTH } from "../../approvals/approval-ask.js";
import { NO_RESPONSE } from "../../runs/assembly/silent-reply.js";
import { USE_TOOL } from "../../tools/tool-bridge.tool-definition.js";

/** The question card an ask_user call shows the person. */
interface AskUserCard {
  text: string;
  detail?: string;
  actions: Array<{ id: string; label: string }>;
}

/** Checks an ask_user call's arguments and builds its card; a call no one could answer throws. */
export function askUserCard(
  args: Record<string, unknown>,
  secrets: readonly string[] | undefined,
): AskUserCard {
  const options = Array.isArray(args.options)
    ? args.options.map((option) => String(option).trim())
    : [];
  if (
    options.length < 2 ||
    options.length > 4 ||
    options.some((option) => option.length === 0 || option.length > 80) ||
    new Set(options).size !== options.length
  ) {
    throw new Error("ask_user requires two to four unique, non-empty options");
  }
  if (typeof args.question !== "string" || args.question.trim().length === 0) {
    // A blank question is a card nobody can answer, not a way to end quietly.
    throw new Error(
      `ask_user requires a question for the person. To finish without a message where staying silent is allowed, reply exactly ${NO_RESPONSE} instead.`,
    );
  }
  // Schema filler such as "placeholder" with "x"/"y" pauses the run on a card
  // that asks nothing; a real question has more than one word or real choices.
  if (!/\s/.test(args.question.trim()) && options.every((option) => option.length === 1)) {
    throw new Error(
      "ask_user needs the actual question and choices for the person. If you do not need to ask, continue without it.",
    );
  }
  return {
    text: args.question,
    ...(typeof args.detail === "string" && args.detail
      ? { detail: redactedAskUserDetail(args.detail, secrets) }
      : {}),
    actions: options.map((label, index) => ({ id: `choice-${index + 1}`, label })),
  };
}

/**
 * The ask card's detail is the one tool argument the product keeps outside the tool call
 * itself: on the card, in the turn checkpoint and in the recorded session. Redact and cap
 * it once, at the argument boundary, so every downstream copy holds the safe value.
 */
export function redactedAskUserDetail(
  detail: string,
  secrets: readonly string[] | undefined,
): string {
  const redacted = redactSecrets(detail, secrets ?? []);
  // A draft within the schema's maxLength is kept as redacted, unchanged. Only a longer one
  // (redaction can expand a short secret past the limit) is cut, one unit below the limit so the
  // appended ellipsis stays within it.
  if (redacted.length <= MAX_APPROVAL_DETAIL_LENGTH) return redacted;
  return `${sliceWellFormed(redacted, MAX_APPROVAL_DETAIL_LENGTH - 1)}…`;
}

/** The arguments an ask_user call carries: directly, or nested in a use_tool wrapper
 * (the wrapper's own normalizer unwraps them, but the streamed message records the
 * nested object verbatim). */
function askUserScrubTarget(call: {
  name?: string;
  arguments?: unknown;
}): Record<string, unknown> | undefined {
  // A provider can stream malformed arguments (a bare string or number); argument
  // preparation rejects those later, so there is nothing to scrub here.
  const args = asObject(call.arguments);
  if (call.name === "ask_user") return args;
  if (call.name !== USE_TOOL || args?.name !== "ask_user") return undefined;
  return asObject(args.arguments);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/** Redacts the ask card's detail in a streamed assistant message, in place, so the session
 * transcript, the turn checkpoint and later provider payloads never hold the raw value. */
export function redactAskUserDetailInMessage(
  message: { role: string; content?: unknown },
  secrets: readonly string[] | undefined,
): void {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const part of message.content) {
    const call = part as { type?: string; name?: string; arguments?: unknown };
    if (call?.type !== "toolCall") continue;
    // A use_tool wrapper can carry ask_user's arguments as a bare string, which argument
    // preparation rejects but the message keeps; redact it whole so no kept copy holds a raw
    // secret. (Unparseable direct arguments reach here as {} plus the parser's argumentsError.)
    const wrapper = call.name === USE_TOOL ? asObject(call.arguments) : undefined;
    if (wrapper?.name === "ask_user" && typeof wrapper.arguments === "string") {
      wrapper.arguments = redactSecrets(wrapper.arguments, secrets ?? []);
    }
    const args = askUserScrubTarget(call);
    if (!args) continue;
    if (typeof args.detail === "string") {
      if (args.detail) args.detail = redactedAskUserDetail(args.detail, secrets);
    } else if ("detail" in args) {
      // A non-string detail never reaches the card (the argument normalizer drops
      // it); drop it here too, so no kept copy holds the raw value.
      delete args.detail;
    }
  }
}
