import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ToolsInput } from "@mastra/core/agent";
import { Agent } from "@mastra/core/agent";
import type { LanguageModel, MastraModelConfig, OpenAICompatibleConfig } from "@mastra/core/llm";
import { resolveModelConfig } from "@mastra/core/llm";
import { Mastra } from "@mastra/core/mastra";
import type { Processor, ProcessorStreamWriter } from "@mastra/core/processors";
import { TokenLimiterProcessor, ToolSearchProcessor } from "@mastra/core/processors";
import { RequestContext } from "@mastra/core/request-context";
import type { WorkflowsStorage } from "@mastra/core/storage";
import { InMemoryStore, MastraCompositeStore } from "@mastra/core/storage";
import type { ToolExecutionContext } from "@mastra/core/tools";
import { createTool } from "@mastra/core/tools";
import { Memory } from "@mastra/memory";
import { MemoryPG, WorkflowsPG } from "@mastra/pg";
import type {
  AdapterContext,
  AgentInputImage,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  AgentSteeringMessage,
} from "@rakazo/adapter-kit";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import type { Pool } from "pg";
import {
  isTerminatingReplyResult,
  isToolPauseResult,
  terminatingReplyText,
} from "../../../approvals/approval-effect.js";
import { ANSWERED_ON_RESUME, buildTurnCheckpoint } from "../../../runs/turn/turn-checkpoint.js";
import { openTurn } from "../../../runs/turn/turn-opening.js";
import type { AgentRuntimeOptions } from "../../../runtime/agent-runtime-options.js";
import {
  openingPromptText,
  speakerText,
  startSteeringText,
  withPromptContext,
} from "../../../runtime/context/turn-history.prompt.js";
import { modelFailure } from "../../../runtime/runtime-errors.js";
import type { RunTool, ToolCallResult } from "../../../runtime/tools/tool-host.js";
import {
  closeTurnText,
  createToolHost,
  releaseToolCallBudget,
  searchedRunTools,
  turnEvents,
} from "../../../runtime/tools/tool-host.js";
import type { Traces } from "../../../telemetry/traces.js";
import { keptStore, override, redacted, toolOutputOf, UNSEALED } from "./mastra-kept.js";
import { runProviderOptions } from "./mastra-thinking.js";
import { observabilityFor, tracingOptions } from "./mastra-tracing.js";

interface MastraOptions extends Pick<AgentRuntimeOptions, "sealer" | "pool" | "model"> {
  /** The process's trace export, which Mastra's spans go to when OTLP is configured. */
  traces?: Traces;
}

// hand-rolled: HR-39 UNAPPROVED (awaiting owner approval)
/** Mastra's memory tables live in their own schema, beside the app's. */
export const SCHEMA = "mastra";

/** Mastra's Postgres stores for the memory and paused-run tables. */
export const stores = (pool: Pool) => {
  const config = { pool, schemaName: SCHEMA };
  return { memory: new MemoryPG(config), workflows: new WorkflowsPG(config) };
};

/**
 * What Mastra keeps for runs: the conversation, and the state of a run paused at a tool, which
 * another process resumes from. On the app's pool, which carries each request's Space to the row
 * policies; without one (tests, a process with no database), in memory. On the pool the tables
 * are created by `pnpm db:migrate` as the owner; the app role cannot.
 */
export const agentStorage = (pool?: Pool) =>
  pool
    ? new MastraCompositeStore({
        id: "rakazo-memory",
        disableInit: true,
        domains: stores(pool),
      })
    : new InMemoryStore({ id: "rakazo-memory" });

/**
 * One bot's conversation of a chat with one person. In a shared Space a run recalls only what the
 * same person's runs kept, so no member's run recalls what another member's tools returned.
 */
export const ofBot = (id: string, botId: string, userId: string) => `${id}:${botId}:${userId}`;

/**
 * The resource every chat of a Space is kept under, whichever of its bots runs in it. Mastra's
 * resource-scoped reads never reach another Space, and the row policies key on it.
 */
export const memoryResource = (spaceId: string) => `space:${spaceId}:chats`;

// hand-rolled: HR-36 UNAPPROVED (awaiting owner approval)
/** A message's text and images as AI SDK parts. */
const partsOf = (text: string, images: readonly AgentInputImage[] = []) => [
  ...(text ? [{ type: "text" as const, text }] : []),
  ...images.map((image) => ({
    type: "file" as const,
    data: image.data,
    mediaType: image.mimeType,
  })),
];

/** A model step's token counts, as Mastra gives them. */
type StepUsage = Partial<Record<string, number>>;

// hand-rolled: HR-35 UNAPPROVED (awaiting owner approval)
/** A model step's token counts as Mastra gave them, under the run's model. */
function usageEvent(usage: StepUsage, request: AgentRunRequest) {
  const read = usage.cachedInputTokens;
  const write = usage.cacheCreationInputTokens;
  return {
    type: "usage",
    provider: request.model.provider,
    model: request.model.id,
    inputTokens:
      usage.inputTokens === undefined ? null : usage.inputTokens - (read ?? 0) - (write ?? 0),
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: read,
    cacheWriteTokens: write,
    reasoningTokens: usage.reasoningTokens,
    totalTokens: usage.totalTokens,
    operationKind: request.usageOperationKind,
  } satisfies AgentRuntimeEvent;
}

// hand-rolled: HR-30 UNAPPROVED (awaiting owner approval)
/**
 * The stream chunk a tool or processor writes into: a runtime event, or a step's token counts
 * (which name no model until the stream says which answered), in order with the text before it.
 * Memory keeps none.
 */
const RAKAZO_CHUNK = "data-rakazo";

/** Writes a runtime event or a step's token counts into the stream. */
const writeEvent = (writer: ProcessorStreamWriter, data: AgentRuntimeEvent | StepUsage) =>
  writer.custom({ type: RAKAZO_CHUNK, data, transient: true });

// hand-rolled: HR-28 UNAPPROVED (awaiting owner approval)
/**
 * The turn's new messages: the person's, with the turn's snapshots after its text, then each that
 * arrived while the run started, with their images. Mastra Memory holds the conversation before
 * them.
 */
function openingMessages(request: AgentRunRequest, steering: readonly AgentSteeringMessage[]) {
  const message = (text: string, images?: AgentInputImage[]) => ({
    role: "user" as const,
    content: partsOf(text, images),
  });
  return [
    message(openingPromptText(withPromptContext(request)), request.currentTurnImages),
    ...steering.map((item) => message(startSteeringText(request, item), item.images)),
  ];
}

// hand-rolled: HR-43 UNAPPROVED (awaiting owner approval)
/**
 * The request's history, for a run without memory: people and other bots as user turns under
 * their speaker label, and the bot's own replies. A run with memory sends none: its thread holds
 * the conversation.
 */
function history(request: AgentRunRequest, remember: boolean) {
  if (remember) return [];
  return request.history.flatMap(({ id, role, speaker, content, images, answersQuestion }) => {
    const parts = partsOf(speaker ? speakerText(speaker, content) : content.trim(), images);
    // The turn's own message, and a person's answer to a question (in the question's message and
    // the call it resumed), go once.
    const sent = (id && id === request.sourceMessageId) || answersQuestion;
    if (role === "system" || sent || !parts.length) return [];
    return { role: speaker ? "user" : role, content: parts };
  });
}

/** The agent a turn runs, which the runtime's one Mastra agent reads from the call's context. */
type TurnAgent = {
  instructions: string;
  model: MastraModelConfig;
  tools: ToolsInput;
  memory?: Memory;
  /** Runs a call to one of the turn's tools. */
  call(name: string, input: unknown, run: ToolExecutionContext): Promise<unknown>;
};
const TURN_AGENT = "rakazo__turnAgent";

/** The turn a Mastra call is part of, read from its request context. */
const turnOf = (requestContext: RequestContext) =>
  (requestContext.get(TURN_AGENT) as () => TurnAgent)();

/** What the turn a call is part of keeps for what Mastra gives no context: ids and paused runs. */
type TurnScope = { id: () => string; runs: WorkflowsStorage };

/** Mastra's router's model for an endpoint's `router`; every model it gives takes v2 calls. */
type RunModel = (
  router: unknown,
) => Promise<Extract<LanguageModel, { specificationVersion: "v2" }>>;
// primitive: resolveModelConfig
export const runModel = resolveModelConfig as RunModel;

// hand-rolled: HR-40 UNAPPROVED (awaiting owner approval)
/**
 * Runs a bot turn on a Mastra Agent: Mastra Memory holds the conversation, Mastra's model list
 * falls back and retries, and Rakazo's tool host runs every tool call.
 */
export class MastraAgentRuntime implements AgentRuntime {
  private readonly running = new Map<string, AbortController>();
  private readonly storage: ReturnType<typeof agentStorage>;
  // hand-rolled: HR-90 UNAPPROVED (awaiting owner approval)
  // One Mastra and agent for every turn: Mastra keeps each Mastra it builds for good. Its id
  // generator and store of paused runs get no context, so they find the turn's in the async one.
  private readonly scope = new AsyncLocalStorage<TurnScope>();
  private readonly agent: Promise<Agent>;

  constructor(private readonly options: MastraOptions) {
    this.storage = agentStorage(options.pool);
    // Every call to the store of paused runs goes to the turn's (a typed copy would repeat its 32).
    const base = this.storage.stores!.workflows!;
    const workflows = override(base, {}, () => this.scope.getStore()?.runs ?? base);
    const storage = new MastraCompositeStore({
      id: "rakazo-runs",
      disableInit: true,
      default: this.storage,
      domains: { workflows },
    });
    // The turn's agent, under a getter Mastra never keeps with a paused run (`RequestContext.toJSON`).
    const turn = ({ requestContext }: { requestContext: RequestContext }) => turnOf(requestContext);
    const none = new Memory({ storage: new InMemoryStore({ id: "rakazo-none" }) });
    const agent = new Agent({
      id: "rakazo-bot",
      name: "Rakazo bot",
      instructions: (call) => turn(call).instructions,
      model: (call) => turn(call).model as never,
      tools: (call) => turn(call).tools,
      // hand-rolled: HR-39 UNAPPROVED (awaiting owner approval)
      // The conversation a Mastra run reads and writes, kept in the run store. Each run bounds
      // the history it recalls by tokens (`messageHistory`), so no message count cuts it short.
      // A function's memory may not be empty: a run without memory gets one it never writes to,
      // as it names no thread.
      memory: (call) => turn(call).memory ?? none,
    });
    this.agent = observabilityFor(options.traces).then((observability) => {
      const idGenerator = () => this.scope.getStore()?.id() ?? randomUUID();
      new Mastra({ agents: { bot: agent }, idGenerator, storage, logger: false, observability });
      return agent;
    });
  }

  // hand-rolled: HR-40 UNAPPROVED (awaiting owner approval)
  describe() {
    const capabilities = { streaming: true, compaction: false, tools: true, scripted: false };
    return { id: "mastra", contractVersion: "1", adapterVersion: "0.1.0", capabilities };
  }

  async abort(runId: string): Promise<void> {
    this.running.get(runId)?.abort();
  }

  // hand-rolled: HR-40 UNAPPROVED (awaiting owner approval)
  async *run(request: AgentRunRequest, context?: Partial<AdapterContext>) {
    const stop = new AbortController();
    const signal = context?.signal ? AbortSignal.any([context.signal, stop.signal]) : stop.signal;
    const scope = {} as TurnScope;
    yield* turnEvents(this.running, request.runId, stop, stop, (push) =>
      this.scope.run(scope, () => this.turn(request, context, push, signal, scope)),
    );
  }

  // hand-rolled: HR-28 UNAPPROVED (awaiting owner approval)
  /**
   * Prepares the turn (its tool host and budget, its new message, and for a saved turn the paused
   * Mastra run it resumes, when Mastra still keeps it), then runs the model loop or resumes that run.
   */
  private async turn(
    runRequest: AgentRunRequest,
    context: Partial<AdapterContext> | undefined,
    push: (event: AgentRuntimeEvent) => void,
    signal: AbortSignal,
    scope: TurnScope,
  ) {
    const request = runRequest;
    const { botId } = request;
    // Memory is kept per person; a run with no person (a local one) keeps it under "local".
    const userId = context?.userId ?? "local";
    const opened = await openTurn(request, signal);
    const { saved, budget, steering } = opened;
    const pausedRun = (saved as { runtimeRunId?: string } | undefined)?.runtimeRunId;
    const host = createToolHost({
      emit: push,
      request,
      toolCallBudget: budget,
      signal,
    });
    try {
      const workflows = await this.storage.getStore("workflows");
      // The paused Mastra run this turn resumes; a pause whose run is gone, or that names none,
      // is answered by a new turn.
      const resume =
        pausedRun && (await workflows?.getWorkflowRunById({ runId: pausedRun }))?.runId;
      // What the turn adds to the conversation Mastra Memory holds.
      const input = resume ? [] : openingMessages(request, steering);
      // Only a run the app lets read its whole chat keeps memory; any other reads its history.
      const remember = request.conversation === true;
      // hand-rolled: HR-29 UNAPPROVED (awaiting owner approval)
      // The app keeps the pause, read once a call paused the turn, in the saved-turn format it
      // stores; Mastra keeps the paused run's state.
      host.captureCheckpoint = async (pendingToolCallId, executionId) =>
        request.onCheckpoint?.(() => {
          const checkpoint = buildTurnCheckpoint({
            pendingToolCallId,
            toolCallCount: host.toolCallBudget.count,
            provider: request.model.provider,
            modelId: request.model.id,
            systemPrompt: request.instructions,
            representedHistoryIds: new Set(opened.representedHistoryIds ?? []),
          });
          return JSON.stringify({ ...checkpoint, runtimeRunId: runId });
        }, executionId);
      // Mastra's model router calls it; its default error processors retry a failed call.
      const { provider: providerId, id: modelId, apiKey } = request.model;
      const routed: OpenAICompatibleConfig = { providerId, modelId, apiKey };
      const model = (this.options.model?.(request.model) ?? routed) as MastraModelConfig;
      // A tool's result that is the turn's final reply.
      let reply: string | undefined;
      const { listed, deferred } = searchedRunTools(request.tools, host);
      const runTools = new Map([...listed, ...deferred].map((tool) => [tool.name, tool]));
      // hand-rolled: HR-10 UNAPPROVED (awaiting owner approval)
      // Rakazo's own tool host runs each call: argument preparation, the tool-call budget,
      // approvals and result shaping; a pause suspends the Mastra run.
      const call = async (name: string, input: unknown, run: ToolExecutionContext) => {
        const tool = runTools.get(name)!;
        const { resumeData, suspend, toolCallId = "" } = run.agent ?? {};
        // Resumed, a question or takeover takes the person's answer as its result; any other
        // paused call, such as one waiting for approval, runs again.
        if (resumeData && ANSWERED_ON_RESUME.has(tool.name)) return resumeData as ToolCallResult;
        // Mastra gives every tool call a stream writer (`@mastra/core/dist/utils-DLnCt6E9.js:913`).
        const emit = (event: AgentRuntimeEvent) => void writeEvent(run.writer!, event);
        const result = await tool.execute(
          toolCallId,
          (input ?? {}) as Record<string, unknown>,
          emit,
        );
        if (isTerminatingReplyResult(result)) reply = terminatingReplyText(result!) ?? "";
        // A call that paused the turn (a question, takeover, approval or protected input)
        // suspends the run, and Mastra keeps it to resume; a call beside it keeps its result.
        const paused = isToolPauseResult(result) || (host.pausePending && result?.terminate);
        return paused ? suspend!({}) : result;
      };
      const mastraTool = (tool: RunTool) =>
        createTool({
          id: tool.name,
          description: tool.description,
          // The tool's JSON Schema, which Mastra's Ajv adapter checks the model's arguments against.
          inputSchema: tool.parameters as never,
          // The tool host already clipped the result to what the model may read.
          toModelOutput: toolOutputOf,
          // hand-rolled: HR-44 UNAPPROVED (awaiting owner approval)
          // Memory keeps a call's arguments as a review shows them, waiting on the person or not.
          transform: {
            transcript: { input: ({ input }) => redacted(input, request.secrets ?? []) },
          },
          // A resumed Mastra run can call a tool it kept from the turn that paused (one
          // `search_tools` loaded), so the call reaches the tool through its request context,
          // which is always the current turn's.
          execute: (input, run) =>
            turnOf(run!.requestContext!).call(tool.name, input, run as ToolExecutionContext),
        });
      const mastraTools = (some: RunTool[]) =>
        Object.fromEntries(some.map((tool) => [tool.name, mastraTool(tool)]));
      const tools = mastraTools(listed);
      const searched = mastraTools(deferred);
      // primitive: ToolSearchProcessor
      // The built-ins the run does not list: `search_tools` finds them and loads what it finds
      // for the next step (`autoLoad`), where the model calls them by name like a listed tool.
      // What is loaded is read from the conversation, so a resumed run still has it.
      const toolSearch = new ToolSearchProcessor({
        tools: searched as never,
        search: { autoLoad: true },
        storage: "context",
      });
      let failure: { error: unknown } | undefined;
      const step = {
        id: "rakazo-step",
        // hand-rolled: HR-35 UNAPPROVED (awaiting owner approval)
        // The step's usage, written before its tools run so a pause never ends the turn first. A
        // step with no model reply, such as one resumed past a pause, has none to report.
        processOutputStep: async ({ usage, messageList, writer }) => {
          const counts = usage && [usage.inputTokens, usage.outputTokens, usage.totalTokens];
          if (counts?.some(Number.isFinite)) await writeEvent(writer!, usage as never);
          return messageList;
        },
      } satisfies Processor;
      // hand-rolled: HR-44 UNAPPROVED (awaiting owner approval)
      // hand-rolled: HR-45 UNAPPROVED (awaiting owner approval)
      // The store that cleans what memory keeps (HR-44) and seals a paused run's state (HR-45).
      const thread = ofBot(request.threadId, botId, userId);
      const resource = memoryResource(context?.spaceId ?? "local");
      const at = {
        seal: this.options.sealer ?? (() => UNSEALED),
        space: context?.spaceId,
        resource,
      };
      const keptRuns = keptStore(this.storage, request.secrets ?? [], at);
      const memory = remember ? new Memory({ storage: keptRuns }) : undefined;
      const turnAgent = { instructions: request.instructions, model, tools, memory, call };
      const requestContext = new RequestContext([[TURN_AGENT, () => turnAgent]]);
      // hand-rolled: HR-42 UNAPPROVED (awaiting owner approval)
      // The ids Mastra gives what the run stores start with the run's id, so deleting the run's
      // reply removes it from memory. Mastra keeps a paused run's state in the same store, so
      // another process can resume it: a run with memory, or one the app can save a pause of. Any
      // other run (no `onCheckpoint`, so no answer resumes it) keeps it in a new store in this
      // call's memory, so nothing it was sent, such as a meeting transcript, is written anywhere.
      const idGenerator = () => `${request.runId}:${randomUUID()}`;
      // The Mastra run this turn starts or resumes, which a pause names.
      const runId = resume || idGenerator();
      const held = remember || request.onCheckpoint ? keptRuns : new InMemoryStore();
      Object.assign(scope, { id: idGenerator, runs: held.stores!.workflows! });
      const agent = await this.agent;

      // hand-rolled: HR-30 UNAPPROVED (awaiting owner approval)
      // The run's window is the default, as Mastra's registry carries none.
      const limit = DEFAULT_MODEL_CONTEXT_WINDOW;
      // primitive: TokenLimiterProcessor
      // A prompt that cannot fit the model's window fails the turn before its call (the
      // limiter's `TripWire`).
      const limiter = new TokenLimiterProcessor({ limit });
      // hand-rolled: HR-30 UNAPPROVED (awaiting owner approval)
      let text = "";
      let pendingFinal = false;
      try {
        // History is recalled newest first until it fills the model's input budget; the limiter
        // keeps every step's prompt within it as tool results add up.
        const memoryOptions = { messageHistory: { maxTokens: limit }, retainFullInput: true };
        const options = {
          abortSignal: signal,
          // Upper bound on model calls in one turn; each call that uses tools leads to another.
          maxSteps: 200,
          // The run's thinking level for every call; the provider decides its own reply limit.
          providerOptions: runProviderOptions(request.model),
          ...(remember && { memory: { thread, resource, options: memoryOptions } }),
          // A step's calls run one at a time, after the reply finished: a call that pauses the
          // turn stops the calls after it, which Mastra runs when the run resumes, and no call is
          // left running when the app stops the turn at the pause.
          toolCallConcurrency: 1,
          eagerToolExecution: false,
          tracingOptions: tracingOptions(request),
          requestContext,
          // The limiter keeps a prompt's newest messages that fit, and every system message.
          inputProcessors: deferred.length ? [toolSearch, limiter] : [limiter],
          outputProcessors: [step],
          // hand-rolled: HR-37 UNAPPROVED (awaiting owner approval)
          // The call limit ends the turn without another model call.
          onIterationComplete: () => (budget.exceeded ? { continue: false } : undefined),
        };
        // The app sends the person's answer, or a takeover's outcome, with every saved turn.
        const answer = { content: request.resumeToolResult?.content ?? [] };
        const result = resume
          ? await agent.resumeStream(answer, { ...options, runId })
          : await agent.stream([...history(request, remember), ...input] as never, {
              ...options,
              runId,
            });
        push({ type: "turn" });
        for await (const chunk of result.fullStream) {
          if ((chunk.type as string) === RAKAZO_CHUNK) {
            const { data } = chunk as unknown as { data: AgentRuntimeEvent | StepUsage };
            const event = "type" in data ? (data as AgentRuntimeEvent) : usageEvent(data, request);
            push(event);
            // Text after earlier text starts a new assistant message.
          } else if (chunk.type === "text-start" && text) push({ type: "turn" });
          else if (chunk.type === "text-delta") {
            text += chunk.payload.text;
            push({ type: "text", text: chunk.payload.text });
          } else if (chunk.type === "reasoning-start") push({ type: "thinking", active: true });
          else if (chunk.type === "reasoning-end") push({ type: "thinking", active: false });
          else if (chunk.type === "error") failure ??= { error: chunk.payload.error };
          else if (chunk.type === "tripwire") failure ??= { error: Error(chunk.payload.reason) };
        }
        // A turn whose last call used tools has not answered yet: text beside a call is narration.
        pendingFinal = (await result.finishReason) === "tool-calls";
      } catch (error) {
        failure ??= { error };
      }
      // An error the turn hit fails it, stopped or not.
      if (failure) throw modelFailure(failure.error, request.model.provider);
      if (host.pausePending) return push({ type: "done", text });
      if (signal.aborted) return push({ type: "done", text: text || "stopped" });
      // Scheduled runs may finish after tools with no visible text.
      text = closeTurnText(text, reply, host, request, push, pendingFinal);
      push(text.trim() ? { type: "done", text } : { type: "done" });
    } finally {
      const keep = signal.aborted || host.pausePending;
      releaseToolCallBudget(request.runId, keep && !budget.exceeded);
    }
  }
}
