import type { AgentRunRequest, AgentRuntimeEvent, ConnectorTool } from "@rakazo/adapter-kit";
import { ModelOutputError } from "@rakazo/adapter-kit";
import { MISSING_TOOL_FINAL_RESPONSE_ERROR } from "@rakazo/core";
import { isTerminatingReplyResult, isToolPauseResult } from "../../approvals/approval-effect.js";
import type { FinishedShellCommand } from "../../computers/sandbox/shell-command-stream.js";
import { liftMcpResultImages } from "../../mcp/mcp-result-images.js";
import { EMPTY_REPLY_TEXT } from "../../messaging/automated-messages.prompt.js";
import { findTools, partitionTools } from "../../tools/builtin-tool-bridge.js";
import { SCHEDULE_TOOL_NAMES } from "../../tools/builtin-work.tool-definition.js";
import { FIND_TOOL, USE_TOOL } from "../../tools/tool-bridge.tool-definition.js";
import { askUserCard } from "./ask-user.js";
import { COMPUTER_MODE_TOOLS } from "./computer-mode.js";
import { reportToolCompletion } from "./tool-completion.js";
import { toolExecutionId } from "./tool-execution-id.js";
import { parametersFor } from "./tool-parameters.js";
import {
  ASK_USER_WAITING_REPLY,
  missingExecutorReply,
  TAKEOVER_REQUESTED_REPLY,
  takeoverReason,
} from "./tool-replies.prompt.js";
import {
  clipToolResultContent,
  isAgentToolExecutionResult,
  keepsResultWhole,
  serializeToolResult,
} from "./tool-results.js";
import { useToolRunTool } from "./use-tool.js";

export interface ToolCallBudget {
  count: number;
  exceeded: boolean;
  limit: number;
  inFlight: number;
}
// Optional fuse kept in memory across a pause; a turn resumed elsewhere starts from its saved count,
// so the oldest paused budget can go once the cap is reached.
const MAX_TOOL_CALL_BUDGETS = 10_000;
const toolCallBudgetsByRun = new Map<string, ToolCallBudget>();

/** Optional self-host fuse. Unset, empty, or 0 means unlimited (default); anything else must be a whole number. */
export function maxToolCallsPerTurn(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_TOOL_CALLS_PER_TURN?.trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new Error(
      `MAX_TOOL_CALLS_PER_TURN must be a whole number of 0 or more (0 or unset means unlimited), got "${raw}"`,
    );
  return Number(raw);
}

/** A part of a tool's result the model reads. */
export type ToolResultPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** What a tool call returns to the runtime: what the model reads, and whether the turn ends. */
export interface ToolCallResult<T = unknown> {
  content: ToolResultPart[];
  details?: T;
  /** The turn ends after this call: a pause, or a result that is the final reply. */
  terminate?: boolean;
  isError?: boolean;
}

/**
 * A run's tool as every runtime calls it: Rakazo's argument preparation, checkpoint before
 * effects, tool-call budget, pauses and result shaping, whatever loop drives it.
 */
export interface RunTool {
  /** The name the model calls it by. */
  name: string;
  /** The connector tool's own name. */
  label: string;
  description: string;
  /** A call that must not run beside a sibling call of the same model step. */
  sequential: boolean;
  parameters: ReturnType<typeof parametersFor>;
  /** Runs a call; `emit` puts its events in the stream of the step that made it. */
  execute(
    toolCallId: string,
    args: Record<string, unknown>,
    emit?: (event: AgentRuntimeEvent) => void,
  ): Promise<ToolCallResult>;
}

/** The run's tools for an agent CLI, which reaches deferred built-ins through use_tool. */
export function runTools(toolDefs: readonly ConnectorTool[], host: ToolHost): RunTool[] {
  const { listed, deferred } = partitionTools(toolDefs);
  const tools = listed.map((tool) => runTool(tool, host, tool.name, { deferred, listed }));
  if (!listed.some((tool) => tool.name === USE_TOOL && !tool.route)) return tools;
  const runnable = new Map(
    [...tools, ...deferred.map((tool) => runTool(tool, host, tool.name, { viaUseTool: true }))]
      .filter((tool) => tool.name !== FIND_TOOL && tool.name !== USE_TOOL)
      .map((tool) => [tool.name, tool]),
  );
  return tools.map((tool) =>
    tool.name === USE_TOOL ? useToolRunTool(tool, runnable, host) : tool,
  );
}

/** The run's listed tools, and the deferred built-ins a runtime that searches them itself loads. */
export function searchedRunTools(toolDefs: readonly ConnectorTool[], host: ToolHost) {
  const { listed, deferred } = partitionTools(toolDefs, true);
  return {
    listed: listed.map((tool) => runTool(tool, host, tool.name, { listed })),
    deferred: deferred.map((tool) => runTool(tool, host, tool.name)),
  };
}

/** Tools that can change the page a sibling page action would type into. */
const PAGE_CHANGING_TOOL_NAMES = new Set([
  "computer_act",
  "open_path",
  "launch_app",
  "browser_navigate",
  "browser_act",
]);

function runTool(
  tool: ConnectorTool,
  host: ToolHost,
  exposedName: string,
  {
    deferred = [],
    listed = [],
    viaUseTool = false,
  }: { deferred?: ConnectorTool[]; listed?: ConnectorTool[]; viaUseTool?: boolean } = {},
): RunTool {
  return {
    name: exposedName,
    label: tool.name,
    description: tool.description,
    // A turn's tool calls run concurrently by default, so a batch that creates a routine and
    // lists routines could read the list before the row exists; the whole batch runs in order
    // when any call in it is sequential. Remember also needs this to avoid competing revision
    // writes, request_secret so a sibling request cannot start after one pauses for its card and
    // share its answer, and the page and desktop tools so a page action is gated against the
    // page it will act on, never one a sibling is about to change.
    sequential:
      SCHEDULE_TOOL_NAMES.has(tool.name) ||
      tool.name === "remember" ||
      tool.name === "request_secret" ||
      PAGE_CHANGING_TOOL_NAMES.has(tool.name),
    parameters: parametersFor(tool),
    execute: async (toolCallId, params, emit = host.emit): Promise<ToolCallResult> => {
      host.signal.throwIfAborted();
      if (
        host.computerModeAllowed &&
        COMPUTER_MODE_TOOLS.has(tool.name) &&
        !host.computerModeAllowed()
      )
        throw new Error("Enter top-level computer mode before using computer tools");
      const args = (params ?? {}) as Record<string, unknown>;
      const keepToolResultWhole = (name: string, callArgs: Record<string, unknown>) =>
        keepsResultWhole(name, callArgs, host.request.verbatimMcpServers);
      const rawCallId =
        toolCallId || `${host.request.runId}:${tool.name}:${host.toolCallSeq.value++}`;
      // Backend idempotency includes the agent namespace; provider wire ids remain untouched.
      const executionId = toolExecutionId(rawCallId, host.agentNamespace);
      // A sequential tail cannot start after its preceding call pauses.
      // This makes the saved sequential tail safe to resolve on resume.
      if (host.pausePending) return { content: [], details: { skipped: true }, terminate: true };
      await host.captureCheckpoint?.(toolCallId || rawCallId, executionId);
      if (host.pausePending) return { content: [], details: { skipped: true }, terminate: true };
      if (!beginToolCall(host, emit)) {
        return {
          content: [{ type: "text", text: "Skipped: tool-call limit reached." }],
          details: { skipped: true },
        };
      }
      emit({
        type: "tool",
        name: tool.name,
        args,
        executionId,
        response: host.modelResponses,
        ...(viaUseTool ? { viaUseTool } : {}),
      });
      const startedAt = Date.now();
      let result: unknown;
      let failure: unknown;
      try {
        result = await (async () => {
          if (tool.name === "request_takeover") {
            host.pausePending = true;
            emit({
              type: "takeover",
              ...(host.request.onCheckpoint ? { executionId } : {}),
              reason: takeoverReason(args),
            });
            return {
              content: [{ type: "text", text: TAKEOVER_REQUESTED_REPLY }],
              details: args,
              terminate: true,
            };
          }
          if (tool.name === "ask_user") {
            // The detail was already redacted when the arguments were prepared.
            const card = askUserCard(args, undefined);
            host.pausePending = true;
            emit({
              type: "ask",
              ...(host.request.onCheckpoint ? { executionId } : {}),
              ...card,
            });
            return {
              content: [{ type: "text", text: ASK_USER_WAITING_REPLY }],
              details: args,
              terminate: true,
            };
          }
          if (tool.name === "request_secret") {
            if (host.request.executeTool) {
              const result = await host.request.executeTool(tool.name, args, executionId);
              if (isAgentToolExecutionResult(result)) return holdPause(host, result);
              return {
                content: [
                  {
                    type: "text",
                    text: serializeToolResult(
                      result,
                      host.request.contextStrategy,
                      tool.name,
                      args,
                    ),
                  },
                ],
                details: result,
              };
            }
            host.pausePending = true;
            return {
              content: [{ type: "text", text: "Protected input requested." }],
              details: args,
              terminate: true,
            };
          }
          if (tool.name === FIND_TOOL) {
            // Outside computer mode, screen tools are reached by entering it, not by search.
            const findable =
              host.computerModeAllowed && !host.computerModeAllowed()
                ? deferred.filter((candidate) => !COMPUTER_MODE_TOOLS.has(candidate.name))
                : deferred;
            const result = await findTools(
              { deferred: findable, listed, search: host.request.searchTools },
              args,
              host.request.unavailableToolReasons,
            );
            return {
              content: [{ type: "text", text: JSON.stringify(result) }],
              details: result,
            };
          }
          if (host.request.executeTool) {
            const result = await host.request.executeTool(
              tool.name,
              args,
              executionId,
              tool.route,
              {
                onShellStillRunning: (completion) => {
                  host.pendingShells.push(completion);
                },
              },
            );
            if (isAgentToolExecutionResult(result)) {
              const held = holdPause(host, result);
              return keepToolResultWhole(tool.name, args) ? held : boundToolResult(held);
            }
            const lifted = liftMcpResultImages(result);
            return {
              content: [
                {
                  type: "text",
                  text: serializeToolResult(
                    lifted.result,
                    host.request.contextStrategy,
                    tool.name,
                    args,
                    host.request.verbatimMcpServers,
                  ),
                },
                ...lifted.images,
              ],
              details: lifted.result,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: missingExecutorReply(tool.name),
              },
            ],
            details: { error: "no executor" },
          };
        })();
        if (keepToolResultWhole(tool.name, args)) return result as ToolCallResult;
        return boundToolResult(result as ToolCallResult);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        // A loop may only end a parallel batch when every result ends it. A single paused or
        // turn-ending call must stop the turn before another model request, or the next
        // assistant message replaces its final reply.
        if (host.pausePending || isTerminatingReplyResult(result)) host.abortTurn();
        endToolCall(host);
        reportToolCompletion(host.request, {
          name: tool.name,
          executionId,
          startedAt,
          result,
          failure,
          paused: host.pausePending,
        });
      }
    },
  };
}

/** A call whose result pauses the turn for the person ends the turn. */
function holdPause(host: Pick<ToolHost, "pausePending">, result: ToolCallResult): ToolCallResult {
  if (isToolPauseResult(result)) host.pausePending = true;
  return result;
}

function boundToolResult<T>(result: ToolCallResult<T>): ToolCallResult<T> {
  if (!result || !Array.isArray(result.content)) return result;
  return {
    ...result,
    content: clipToolResultContent(result.content),
  };
}

interface EventQueue {
  push(event: AgentRuntimeEvent): void;
  fail(error: Error): void;
  close(): void;
  /** Closes the queue when `work` finishes, or fails it with the error `work` throws. */
  follow(work: Promise<unknown>): Promise<void>;
  iterate(): AsyncIterable<AgentRuntimeEvent>;
}

/** What a turn's tool host starts with: nothing called, paused, counted or waiting yet. */
type FreshHostState = "toolCallSeq" | "abortTurn" | "pausePending" | "pendingShells";

/** A turn's tool host from the parts the runtime gives it; `abortTurn` does nothing unless given. */
export function createToolHost<T extends ToolHost = ToolHost>(
  parts: Omit<T, FreshHostState> & Partial<Pick<ToolHost, "abortTurn">>,
): T {
  return {
    ...{ toolCallSeq: { value: 0 }, abortTurn: () => undefined },
    ...{ pausePending: false, pendingShells: [] },
    ...parts,
  } as unknown as T;
}

/** What a run's tools share with the loop that calls them. */
export interface ToolHost {
  /** Puts a runtime event in the run's stream, in order with the reply. */
  emit(event: AgentRuntimeEvent): void;
  request: AgentRunRequest;
  computerModeAllowed?: () => boolean;
  toolCallBudget: ToolCallBudget;
  /** Fallback uniqueness when the model omits toolCallId. */
  toolCallSeq: { value: number };
  abortTurn(): void;
  signal: AbortSignal;
  agentNamespace?: string;
  pausePending: boolean;
  captureCheckpoint?: (toolCallId: string, executionId: string) => Promise<void>;
  /** Shell commands that returned output and are still running. */
  pendingShells: Array<Promise<FinishedShellCommand>>;
  /** Model responses started by the main agent. Helpers reset it, so each of their calls counts. */
  modelResponses?: number;
}

export function toolCallBudgetExceededMessage(limit: number) {
  return `I stopped after reaching the limit of ${limit} tool calls in this turn. Send another message to continue.`;
}

/**
 * A finished turn's reply with what it adds, streamed: the call-limit notice, a tool's final
 * reply, or the empty-reply text when nothing was said and the run may not stay silent. A turn
 * whose last call used tools (`pendingFinal`) has not answered: text beside a call is narration,
 * so it fails, or ends silent where the run may.
 */
export function closeTurnText(
  text: string,
  finalReply: string | undefined,
  host: Pick<ToolHost, "toolCallBudget" | "pausePending">,
  request: { allowSilentEmpty?: boolean; emptyResponseText?: string },
  push: (event: AgentRuntimeEvent) => void,
  pendingFinal = false,
): string {
  const { toolCallBudget: budget, pausePending } = host;
  if (pendingFinal && finalReply === undefined && !budget.exceeded && !pausePending) {
    if (!request.allowSilentEmpty) throw new ModelOutputError(MISSING_TOOL_FINAL_RESPONSE_ERROR);
    return "";
  }
  const ending = budget.exceeded
    ? toolCallBudgetExceededMessage(budget.limit)
    : pausePending
      ? undefined
      : finalReply ||
        (text.trim() || request.allowSilentEmpty
          ? undefined
          : request.emptyResponseText?.trim() || EMPTY_REPLY_TEXT);
  if (!ending) return text;
  const added = text.trim() ? `\n\n${ending}` : ending;
  push({ type: "text", text: added });
  return text + added;
}

export function toolCallBudgetFor(runId: string, savedCount = 0): ToolCallBudget {
  const existing = toolCallBudgetsByRun.get(runId);
  if (existing) {
    existing.inFlight = 0;
    existing.limit = maxToolCallsPerTurn();
    existing.count = Math.max(existing.count, savedCount);
    return existing;
  }
  const budget: ToolCallBudget = {
    count: savedCount,
    exceeded: false,
    limit: maxToolCallsPerTurn(),
    inFlight: 0,
  };
  if (budget.limit === 0) return budget;
  if (toolCallBudgetsByRun.size >= MAX_TOOL_CALL_BUDGETS) {
    const oldest = toolCallBudgetsByRun.keys().next().value;
    if (oldest !== undefined) toolCallBudgetsByRun.delete(oldest);
  }
  toolCallBudgetsByRun.set(runId, budget);
  return budget;
}

export function releaseToolCallBudget(runId: string, keepForResume: boolean) {
  if (!keepForResume) toolCallBudgetsByRun.delete(runId);
}

function maybeAbortToolCallBudget(host: ToolHost) {
  if (host.toolCallBudget.exceeded && host.toolCallBudget.inFlight === 0) {
    host.abortTurn();
  }
}

function beginToolCall(host: ToolHost, emit: ToolHost["emit"]): boolean {
  const budget = host.toolCallBudget;
  if (budget.limit <= 0) {
    budget.count += 1;
    return true;
  }
  if (budget.exceeded) {
    maybeAbortToolCallBudget(host);
    return false;
  }
  budget.count += 1;
  if (budget.count <= budget.limit) {
    budget.inFlight += 1;
    return true;
  }
  if (!budget.exceeded) {
    budget.exceeded = true;
    emit({
      type: "progress",
      text: `Stopped: more than ${budget.limit} tool calls in one turn.`,
    });
  }
  maybeAbortToolCallBudget(host);
  return false;
}

function endToolCall(host: ToolHost) {
  host.toolCallBudget.inFlight = Math.max(0, host.toolCallBudget.inFlight - 1);
  maybeAbortToolCallBudget(host);
}

/**
 * A turn's events as its run reads them. `running` holds the run while it works, so a stop can
 * find it; a reader that stops reading stops the turn, and the run ends once the turn has.
 */
export async function* turnEvents<T>(
  running: Map<string, T>,
  runId: string,
  entry: T,
  stop: AbortController,
  turn: (push: (event: AgentRuntimeEvent) => void) => Promise<unknown>,
): AsyncGenerator<AgentRuntimeEvent> {
  const queue = createQueue();
  running.set(runId, entry);
  const work = queue.follow(turn(queue.push));
  try {
    yield* queue.iterate();
  } finally {
    stop.abort();
    await work;
    if (running.get(runId) === entry) running.delete(runId);
  }
}

export function createQueue(): EventQueue {
  const items: AgentRuntimeEvent[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let failure: Error | undefined;
  return {
    push(event) {
      items.push(event);
      wake?.();
    },
    fail(error) {
      failure = error;
      closed = true;
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    follow(work) {
      return work.then(
        () => this.close(),
        (error: unknown) => this.fail(error instanceof Error ? error : new Error(String(error))),
      );
    },
    async *iterate() {
      while (true) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (failure) throw failure;
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}
