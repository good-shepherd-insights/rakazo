import type { MastraDBMessage } from "@mastra/core/agent/message-list";
import { MastraCompositeStore } from "@mastra/core/storage";
import { isRecord, redactSecrets } from "@rakazo/core";
import type { ToolResultPart } from "ai";
import { TRANSCRIPT_RESULT_OMITTED } from "../../../meetings/meeting-chat.prompt.js";
import type { RunSealer, SealedColumn } from "../../../runtime/agent-runtime-options.js";
import {
  calledTool,
  mapStrings,
  readsMeetingTranscript,
  redactToolArgsForReview,
  SECRET_TOOL,
} from "../../../runtime/transcript/kept-text.js";
import type { RunTranscriptMessage } from "../../../runtime/transcript/run-transcript.js";
import type { agentStorage } from "./mastra-runtime.js";

/**
 * What the Mastra runtime keeps of a run: its memory and its paused state, each kept as the app
 * keeps a turn's.
 */

// hand-rolled: HR-44 UNAPPROVED (awaiting owner approval)
/** A call's arguments, or another record it carries, without what a review never shows. */
export const redacted = (value: unknown, secrets: readonly string[]) =>
  isRecord(value) ? redactToolArgsForReview(value, [...secrets]) : value;

type Call = { toolName: string; args?: Record<string, unknown>; result?: unknown };

/**
 * What memory keeps of a call's result: none of a tool whose result is a secret, nor a meeting
 * transcript's (a later turn reads it again through its access policy). Any other result is kept
 * whole; recall is bounded by tokens (`messageHistory.maxTokens`). The tool's `transform` cleans
 * its arguments.
 */
export function keptCall<C extends Call>(call: C) {
  const meeting = readsMeetingTranscript(call.toolName, call.args);
  const secret = SECRET_TOOL.test(calledTool(call.toolName, call.args));
  if (call.result === undefined || (!meeting && !secret)) return { call, omitted: false };
  const isError = isRecord(call.result) ? call.result.isError : undefined;
  const content = meeting ? [{ type: "text", text: TRANSCRIPT_RESULT_OMITTED }] : [];
  return { call: { ...call, result: { isError, content } }, omitted: true };
}

// hand-rolled: HR-45 UNAPPROVED (awaiting owner approval)
/** A column that keeps each document as it is, for a run with no sealer or no Space. */
export const UNSEALED: SealedColumn = {
  seal: async (_rowId, _owner, document) => document as object,
  open: async (_rowId, _owner, stored) => stored,
};

export type Part = Exclude<RunTranscriptMessage["content"], string>[number];

// hand-rolled: HR-36 UNAPPROVED (awaiting owner approval)
/**
 * A tool result's text as the AI SDK's tool output. A result with an image gets none, so Mastra
 * converts its content itself (`convertMcpContentToolResultOutput`).
 */
export function toolOutputOf(result: unknown): ToolResultPart["output"] | undefined {
  type Content = readonly Extract<Part, { type: "text" | "image" }>[];
  const { content = [], isError } = result as { content?: Content; isError?: boolean };
  if (content.some((part) => part.type === "image")) return undefined;
  const value = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return isError ? { type: "error-text", value } : { type: "text", value };
}

// hand-rolled: HR-44 UNAPPROVED (awaiting owner approval)
/**
 * A store with some of its methods replaced by `own`, and every other call made on the store
 * `current` returns (the store itself by default). A method stays bound to the store it is read
 * from, as its private fields need.
 */
export function override<T extends object>(store: T, own: Partial<T>, current = () => store) {
  return new Proxy(store, {
    get: (_, key) => {
      if (Object.hasOwn(own, key)) return Reflect.get(own, key);
      const target = current();
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The store a run's memory writes through. Mastra writes a run's messages to its memory store from
 * two places, the save queue after each tool step and the message-history processor when the run
 * ends, with no hook between the message and the store (see hand-rolled.md). So every message
 * is cleaned on its way in, and the store never holds what the app would not keep.
 */
export function keptStore(
  storage: ReturnType<typeof agentStorage>,
  secrets: readonly string[],
  at: { seal: RunSealer; space?: string; resource: string },
) {
  const store = storage.stores!.memory!;
  const runs = storage.stores!.workflows!;
  const hide = (text: string) => redactSecrets(text, secrets);
  const keep = (message: MastraDBMessage) => {
    const parts = message.content.parts.map((part) => {
      if (part.type !== "tool-invocation") return part;
      const { call, omitted } = keptCall(part.toolInvocation);
      if (!omitted) return part;
      // Recall reads the model's copy of a result first, so an omitted one goes from it too.
      const { providerMetadata = {} } = part;
      const mastra = { ...providerMetadata.mastra, modelOutput: toolOutputOf(call.result) };
      const toolInvocation = call as typeof part.toolInvocation;
      return { ...part, toolInvocation, providerMetadata: { ...providerMetadata, mastra } };
    });
    // The run's secrets go from everything it keeps.
    const content = mapStrings({ ...message.content, parts }, hide);
    return { ...message, content } as MastraDBMessage;
  };
  const memory = override(store, {
    saveMessages: (args) => store.saveMessages({ ...args, messages: args.messages.map(keep) }),
  });
  // hand-rolled: HR-45 UNAPPROVED (awaiting owner approval)
  // A paused run's state is kept sealed; its status, time and an empty context (which Mastra's
  // update of a run requires, `updateWorkflowState`) stay beside it for Mastra's queries.
  const table = at.space ? at.seal(at.space, "mastra_workflow_snapshot", "snapshot") : UNSEALED;
  const open = <T>(run: { runId: string; workflowName: string }, stored: T) =>
    table.open(run.runId, run.workflowName, stored);
  const workflows = override(runs, {
    persistWorkflowSnapshot: async ({ snapshot, ...run }) => {
      const beside = { status: snapshot.status, timestamp: snapshot.timestamp, context: {} };
      const sealed = (await table.seal(run.runId, run.workflowName, snapshot, beside)) as never;
      // Under the Space's resource, which the row policies key on: a run without memory names none.
      return runs.persistWorkflowSnapshot({ ...run, resourceId: at.resource, snapshot: sealed });
    },
    loadWorkflowSnapshot: async (run) => open(run, await runs.loadWorkflowSnapshot(run)),
    getWorkflowRunById: async (query) => {
      const run = await runs.getWorkflowRunById(query);
      return run && { ...run, snapshot: await open(run, run.snapshot) };
    },
  });
  return new MastraCompositeStore({
    id: "rakazo-run",
    disableInit: true,
    default: storage,
    domains: { memory, workflows },
  });
}
