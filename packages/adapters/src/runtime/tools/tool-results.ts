import type { AgentRunRequest, AgentToolExecutionResult } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { sliceWellFormed } from "@rakazo/core";
import { isInternalTermination, isToolPauseResult } from "../../approvals/approval-effect.js";
import { isVerbatimMcpResult } from "../../mcp/verbatim-mcp-result.js";
import { shortenToolResultText } from "../context/context-selection.js";

/** Keep editable source and fleet instruction versions intact; these tools bound their own output. */
export const VERBATIM_TOOL_RESULTS: ReadonlySet<string> = new Set(["skill_read", "list_fleet"]);

/** Whether a tool call's result reaches the model whole instead of clipped. */
export const keepsResultWhole = (
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
) => VERBATIM_TOOL_RESULTS.has(name) || isVerbatimMcpResult(name, args, verbatimMcpServers);

export const TOOL_RESULT_TEXT_LIMIT = 12_000;

export function clipToolResultText(text: string, limit: number = TOOL_RESULT_TEXT_LIMIT): string {
  return text.length > limit ? `${sliceWellFormed(text, limit)}…` : text;
}

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
) {
  try {
    const text = JSON.stringify(result);
    if (!text) return "ok";
    // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
    if (text.length <= TOOL_RESULT_TEXT_LIMIT || keepsResultWhole(name, args, verbatimMcpServers))
      return text;
    return (strategy ?? DEFAULT_CONTEXT_STRATEGY) === "current"
      ? clipToolResultText(text)
      : shortenToolResultText(text, TOOL_RESULT_TEXT_LIMIT, { name, arguments: args });
  } catch {
    return "ok";
  }
}

/**
 * Share one remaining character budget across all text parts.
 * Later text is omitted once the aggregate limit is exhausted; non-text parts stay.
 */
export function clipToolResultContent<T>(
  content: T[],
  limit: number = TOOL_RESULT_TEXT_LIMIT,
): T[] {
  let remaining = limit;
  const clipped: T[] = [];
  for (const part of content) {
    if (
      !part ||
      typeof part !== "object" ||
      !("type" in part) ||
      (part as { type?: unknown }).type !== "text" ||
      !("text" in part)
    ) {
      clipped.push(part);
      continue;
    }
    if (remaining <= 0) continue;
    const text = String((part as { text: unknown }).text);
    if (text.length <= remaining) {
      clipped.push(part);
      remaining -= text.length;
      continue;
    }
    clipped.push({ ...part, text: clipToolResultText(text, remaining) });
    remaining = 0;
  }
  return clipped;
}

/** A tool result the runtime passes to the model as content; pauses and endings only from Rakazo itself. */
export function isAgentToolExecutionResult(result: unknown): result is AgentToolExecutionResult {
  if (
    !result ||
    typeof result !== "object" ||
    (result as { kind?: unknown }).kind !== "agent_tool_result" ||
    (((result as { terminate?: unknown }).terminate === true || isToolPauseResult(result)) &&
      !isInternalTermination(result)) ||
    !("content" in result)
  ) {
    return false;
  }
  const content = (result as { content?: unknown }).content;
  return (
    Array.isArray(content) &&
    content.every(
      (item) =>
        item &&
        typeof item === "object" &&
        ((item as { type?: unknown }).type === "text" ||
          (item as { type?: unknown }).type === "image"),
    )
  );
}
