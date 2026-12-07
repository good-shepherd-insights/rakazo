import type { AgentToolCompletion } from "@rakazo/adapter-kit";
import { isRecord, redactSecrets } from "@rakazo/core";
import { sanitizeConnectorError } from "../../integrations/connector-safety.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import { USE_TOOL } from "../../tools/tool-bridge.tool-definition.js";
import { sanitizeSensitiveText } from "../runtime-errors.js";

/**
 * The most of one call's result, or of any one text in its arguments, kept for later turns. The
 * bound is applied once, when the reply is saved, so the replay of a reply never changes.
 */
export const TOOL_CALL_TEXT_MAX_CHARS = 1_000;

/** Stands in for an image a call returned. */
const IMAGE_NOT_KEPT = "[image not kept]";

/** A JSON field whose name says it holds a credential, with its string value. */
const CREDENTIAL_FIELD =
  /("[\w-]*(?:api[_-]?key|token|password|passwd|secret|authorization|credential)[\w-]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

function cleanToolText(text: string, secrets: string[]): string {
  return sanitizeSensitiveText(redactSecrets(text, secrets)).replace(
    CREDENTIAL_FIELD,
    '$1"[redacted]"',
  );
}

const notKept = (chars: number) => `\n… [${chars} characters not kept] …\n`;

/**
 * Text bounded to `max` characters, keeping its start and end (where a command's output usually
 * ends with what matters) and saying how much was left out, so it never reads as unfinished.
 * Secrets are redacted in each kept part, with a margin so one cut at the edge is still caught.
 */
export function bounded(text: string, max: number, secrets: string[] = []): string {
  const clean = (part: string) => cleanToolText(part, secrets);
  if (text.length <= max) return clean(text);
  const margin = 200;
  const headLength = Math.floor(max * 0.7);
  const tailLength = max - headLength;
  const head = clean(text.slice(0, headLength + margin)).slice(0, headLength);
  const tail = clean(text.slice(-(tailLength + margin))).slice(-tailLength);
  return `${head}${notKept(text.length - max)}${tail}`;
}

/** `value` with `change` applied to each string it holds, however deep, but under `asIs` keys. */
export const mapStrings = (
  value: unknown,
  change: (text: string) => string,
  asIs?: RegExp,
): unknown =>
  typeof value === "string"
    ? change(value)
    : Array.isArray(value)
      ? value.map((item) => mapStrings(item, change, asIs))
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
              key,
              typeof item === "string" && asIs?.test(key) ? item : mapStrings(item, change, asIs),
            ]),
          )
        : value;

const SENSITIVE_REVIEW_ARG_KEY =
  /password|secret|token|api[_-]?key|authorization|cookie|credential/i;

export function redactToolArgsForReview(
  args: Record<string, unknown>,
  secrets: string[],
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const redactedKey = redactSecrets(key, secrets);
    if (SENSITIVE_REVIEW_ARG_KEY.test(key)) {
      redacted[redactedKey] = "[redacted]";
      continue;
    }
    if (typeof value === "string") {
      redacted[redactedKey] = redactSecrets(value, secrets);
      continue;
    }
    if (value == null || typeof value === "number" || typeof value === "boolean") {
      redacted[redactedKey] = value;
      continue;
    }
    try {
      const serialized = JSON.stringify(value);
      redacted[redactedKey] =
        serialized === undefined
          ? "[unserializable]"
          : redactNestedReviewValue(JSON.parse(serialized), secrets);
    } catch {
      redacted[redactedKey] = "[unserializable]";
    }
  }
  return redacted;
}

function redactNestedReviewValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactNestedReviewValue(item, secrets));
  }
  if (value == null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nestedValue]) => [
      redactSecrets(key, secrets),
      SENSITIVE_REVIEW_ARG_KEY.test(key)
        ? "[redacted]"
        : redactNestedReviewValue(nestedValue, secrets),
    ]),
  );
}

/** Tools whose results are never kept: what they return is a secret. */
export const SECRET_TOOL = /secret/i;

/** The most of all results one reply keeps; later results get what is left, then none. */
export const TOOL_REPLY_RESULTS_MAX_CHARS = 8_000;
const TOOL_RESULT_MIN_CHARS = 200;
/** Lists and nesting in arguments are kept generously; only pathological shapes are bounded. */
const ARGUMENT_ITEMS_MAX = 100;
const ARGUMENT_DEPTH_MAX = 8;

/** The most a reply's next result keeps once `spent` characters of its results are kept, if any. */
export function replyResultMax(spent: number): number | undefined {
  const left = TOOL_REPLY_RESULTS_MAX_CHARS - spent;
  return left >= TOOL_RESULT_MIN_CHARS ? Math.min(TOOL_CALL_TEXT_MAX_CHARS, left) : undefined;
}

/** A call's argument as a kept turn keeps it: each text bounded, lists and nesting bounded. */
export function keptArgument(
  value: unknown,
  depth: number,
  secrets: string[],
  bound = bounded,
): unknown {
  if (typeof value === "string") return bound(value, TOOL_CALL_TEXT_MAX_CHARS, secrets);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= ARGUMENT_DEPTH_MAX) return "[nested too deep to keep]";
  if (Array.isArray(value))
    return value
      .slice(0, ARGUMENT_ITEMS_MAX)
      .map((item) => keptArgument(item, depth + 1, secrets, bound));
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, ARGUMENT_ITEMS_MAX)
        .map(([key, item]) => [key, keptArgument(item, depth + 1, secrets, bound)]),
    );
  return undefined;
}

/**
 * The tool a call runs: the one `use_tool` names, else the one called. A runtime records a call
 * made through `use_tool` under that name, so a rule about a tool's results reads this one.
 */
export function calledTool(toolName: string, args?: unknown): string {
  const inner = toolName === USE_TOOL && isRecord(args) ? args.name : undefined;
  return typeof inner === "string" ? inner : toolName;
}

/**
 * Whether a call reads a meeting transcript, whose result is never kept: it is read again
 * through its access policy, including after the meeting is deleted.
 */
export function readsMeetingTranscript(toolName: string, args?: unknown): boolean {
  return calledTool(toolName, args) === READ_MEETING_TRANSCRIPT;
}

/** What the model read back from a call (or its error), redacted and bounded to `max`. */
export function keptToolResult(
  completion: Pick<AgentToolCompletion, "name"> & Partial<AgentToolCompletion>,
  secrets: string[],
  max = TOOL_CALL_TEXT_MAX_CHARS,
  bound = bounded,
): string | undefined {
  if (
    completion.paused ||
    SECRET_TOOL.test(completion.name) ||
    readsMeetingTranscript(completion.name)
  )
    return undefined;
  let text: string;
  if (completion.error !== undefined) text = sanitizeConnectorError(completion.error, secrets);
  else {
    const content = (completion.result as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return undefined;
    text = content
      .map((part: { type?: unknown; text?: unknown }) =>
        part?.type === "text" && typeof part.text === "string"
          ? part.text
          : part?.type === "image"
            ? IMAGE_NOT_KEPT
            : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  const whole = text.trim();
  return whole ? bound(whole, max, secrets) : undefined;
}
