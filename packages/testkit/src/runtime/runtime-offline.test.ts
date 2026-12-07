import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRunRequest, AgentRuntimeEvent, ConnectorTool } from "@rakazo/adapter-kit";
import {
  approvalPausedToolResult,
  builtinAgentTools,
  EMPTY_REPLY_TEXT,
  toolCallBudgetExceededMessage,
} from "@rakazo/adapters";
import * as Core from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelEmulatorRequest } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { agentRuntimeUnderTest } from "./agent-runtime-under-test.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const writeTool: ConnectorTool = {
  name: "write_file",
  description: "Save a UTF-8 file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

function runRequest(
  model: AgentRunRequest["model"],
  overrides: Partial<AgentRunRequest> = {},
): AgentRunRequest {
  return {
    botId: "fixture-bot",
    threadId: "fixture-thread",
    runId: randomUUID(),
    // A chat's turn, as run-model-turn builds it: a runtime may keep the conversation.
    conversation: true,
    prompt: "Save hello to notes.txt.",
    instructions: "Complete the requested task.",
    history: [],
    tools: [writeTool],
    model,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<AgentRuntimeEvent>, events: AgentRuntimeEvent[] = []) {
  for await (const event of stream) events.push(event);
  return events;
}

function latestToolResult(request: ModelEmulatorRequest) {
  return request.messages.findLast((message) => message.role === "tool");
}

/** A reply that writes `content` to notes.txt with write_file. */
const write = (id: string, content: string) =>
  ({ type: "tool", id, name: "write_file", arguments: { path: "notes.txt", content } }) as const;
/** The names of the tools a model request offered. */
const toolNames = (request: ModelEmulatorRequest) =>
  (request.tools ?? []).map((tool) => tool.function.name);

/** A 1x1 PNG, base64. */
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

describe("a real agent runtime against an offline model HTTP endpoint", () => {
  it("retries a dropped stream and an overloaded provider after tool work without replaying the effect", async () => {
    const delay = vi.spyOn(Core, "abortableDelay").mockResolvedValue(undefined);
    try {
      let retryMessages: ModelEmulatorRequest["messages"] | undefined;
      const assertRetryContext = (request: ModelEmulatorRequest) => {
        expect(latestToolResult(request)?.tool_call_id).toBe("retry-write");
        if (retryMessages) expect(request.messages).toEqual(retryMessages);
        else retryMessages = request.messages;
      };
      const server = await startModelEmulator({
        steps: [
          {
            expect() {},
            response: write("retry-write", "hello"),
          },
          { expect: assertRetryContext, response: { type: "disconnect" } },
          {
            expect: assertRetryContext,
            response: {
              type: "error",
              status: 503,
              message: "Codex error: Our servers are currently overloaded. Please try again later.",
            },
          },
          { expect: assertRetryContext, response: { type: "text", text: "Saved." } },
        ],
      });
      cleanups.push(() => server.close());
      const executeTool = vi.fn(async () => ({ ok: true }));
      const events = await collect(
        (await agentRuntimeUnderTest()).run(runRequest(server.model, { executeTool })),
      ).catch((error) => {
        server.assertComplete();
        throw error;
      });
      server.assertComplete();
      expect(server.requests).toHaveLength(4);
      expect(executeTool).toHaveBeenCalledOnce();
      expect(events.filter((event) => event.type === "text")).toEqual([
        { type: "text", text: "Saved." },
      ]);
      expect(events.at(-1)).toEqual({ type: "done", text: "Saved." });
    } finally {
      delay.mockRestore();
    }
  });

  it("keeps a long chat inside the model's window, dropping the oldest messages and clipping a large tool result", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          expect(request) {
            const sent = JSON.stringify(request.messages);
            expect(sent).toContain("Save hello to notes.txt.");
            expect(sent).toContain("Old message 99 ");
            expect(sent).not.toContain("Old message 0 ");
          },
          response: write("bounded-tool", "hello"),
        },
        {
          expect(request) {
            expect(latestToolResult(request)?.tool_call_id).toBe("bounded-tool");
            expect(String(latestToolResult(request)?.content)).toContain("truncated");
          },
          response: { type: "text", text: "Saved." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(
          { ...server.model, contextWindow: 8192, maxTokens: 1024 },
          {
            // A run without memory reads the history the app sends.
            conversation: undefined,
            history: Array.from({ length: 100 }, (_, index) => ({
              id: `old-${index}`,
              role: "user" as const,
              content: `Old message ${index} ${"filler ".repeat(80)}`,
            })),
            executeTool: async () => ({ original: "0 ".repeat(45_000) }),
          },
        ),
      ),
    ).catch((error) => {
      server.assertComplete();
      throw error;
    });
    server.assertComplete();
    expect(events.at(-1)).toEqual({ type: "done", text: "Saved." });
  });

  it("sends the same provider context whatever context strategy the request names", async () => {
    let firstMessages: ModelEmulatorRequest["messages"] | undefined;
    let firstTools: ModelEmulatorRequest["tools"] | undefined;
    const server = await startModelEmulator({
      steps: [
        {
          expect(request) {
            firstMessages = request.messages;
            firstTools = request.tools;
          },
          response: { type: "text", text: "Done." },
        },
        {
          expect(request) {
            expect(request.messages).toEqual(firstMessages);
            expect(request.tools).toEqual(firstTools);
          },
          response: { type: "text", text: "Done." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const history = Array.from({ length: 40 }, (_, index) => ({
      id: `paired-${index}`,
      role: "user" as const,
      content: `Original ${index}: ${"bounded historical evidence ".repeat(20)}`,
    }));
    const tools = ["read_history", "search_history"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object" as const, properties: {} },
    }));
    for (const contextStrategy of [undefined, "retrieval"] as const)
      await collect(
        (await agentRuntimeUnderTest()).run(
          runRequest(
            { ...server.model, contextWindow: 8192, maxTokens: 1024 },
            {
              conversation: undefined,
              history,
              tools,
              executeTool: async () => ({}),
              contextStrategy,
            },
          ),
        ),
      );
    server.assertComplete();
    // A chat that fits is sent whole.
    expect(JSON.stringify(firstMessages)).toContain("Original 0:");
    expect(JSON.stringify(firstMessages)).toContain("Original 39:");
  });

  it("clips a large tool result in a separate helper run as in its parent", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "tool",
            id: "delegate",
            name: "run_subagent",
            arguments: { name: "helper", task: "Save hello to notes.txt." },
          },
        },
        {
          expect(request) {
            expect(latestToolResult(request)?.tool_call_id).toBe("delegate");
          },
          response: { type: "text", text: "Started." },
        },
        {
          expect(request) {
            expect(request.tools?.some((tool) => tool.function.name === "run_subagent")).toBe(
              false,
            );
            expect(JSON.stringify(request.messages)).toContain("Save hello to notes.txt.");
          },
          response: write("child-write", "hello"),
        },
        {
          expect(request) {
            expect(latestToolResult(request)?.tool_call_id).toBe("child-write");
            expect(String(latestToolResult(request)?.content)).toContain("truncated");
          },
          response: { type: "text", text: "Saved." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const runtime = await agentRuntimeUnderTest();
    const model = { ...server.model, contextWindow: 8192, maxTokens: 1024 };
    await collect(
      runtime.run(
        runRequest(model, {
          tools: [
            {
              name: "run_subagent",
              description: "Delegate a task",
              inputSchema: {
                type: "object",
                properties: { name: { type: "string" }, task: { type: "string" } },
                required: ["task"],
              },
            },
          ],
          executeTool: async () => ({ ok: true }),
        }),
      ),
    );
    await collect(
      runtime.run(
        runRequest(model, {
          runId: "independent-helper",
          prompt: "Save hello to notes.txt.",
          tools: [writeTool],
          executeTool: async () => ({ original: "0 ".repeat(31_500) }),
        }),
      ),
    );
    server.assertComplete();
  });

  it("assembles fragmented tool arguments, executes the write, and sends its result back", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-runtime-offline-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const calls: Array<{ name: string; args: Record<string, unknown>; id?: string }> = [];
    const server = await startModelEmulator({
      apiKey: "fixture-only-key",
      steps: [
        {
          expect(request) {
            expect(request.messages.at(-1)).toMatchObject({
              role: "user",
              content: "Save hello to notes.txt.",
            });
            expect(request.tools).toContainEqual(
              expect.objectContaining({
                function: expect.objectContaining({ name: "write_file" }),
              }),
            );
          },
          response: {
            type: "tool",
            id: "write-1",
            name: "write_file",
            arguments: { path: "notes.txt", content: "hello\n" },
            argumentChunks: ['{"pa', 'th":"notes.', 'txt","content":"hel', "lo\\", 'n"}'],
          },
        },
        {
          expect(request) {
            const sent = request.messages.find((message) => message.role === "assistant")
              ?.tool_calls?.[0];
            expect(sent).toMatchObject({
              id: "write-1",
              type: "function",
              function: { name: "write_file" },
            });
            // Mastra sends the arguments with their keys sorted; their meaning is what counts.
            expect(JSON.parse(String(sent?.function.arguments))).toEqual({
              path: "notes.txt",
              content: "hello\n",
            });
            expect(latestToolResult(request)).toMatchObject({ tool_call_id: "write-1" });
            expect(JSON.parse(String(latestToolResult(request)?.content))).toEqual({
              path: "notes.txt",
              bytes: 6,
            });
          },
          response: { type: "text", text: "Saved notes.txt." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          async executeTool(name, args, id) {
            calls.push({ name, args, id });
            expect(name).toBe("write_file");
            expect(args.path).toBe("notes.txt");
            await writeFile(path.join(dir, "notes.txt"), String(args.content));
            return { path: "notes.txt", bytes: Buffer.byteLength(String(args.content)) };
          },
        }),
      ),
    ).catch((error) => {
      try {
        server.assertComplete();
      } catch (fixtureError) {
        throw new AggregateError(
          [error, fixtureError],
          "the runtime failed and model fixture validation also failed",
        );
      }
      throw error;
    });
    server.assertComplete();
    expect(calls).toEqual([
      {
        name: "write_file",
        args: { path: "notes.txt", content: "hello\n" },
        id: JSON.stringify(["pi-tool", "main", "write-1"]),
      },
    ]);
    expect(await readFile(path.join(dir, "notes.txt"), "utf8")).toBe("hello\n");
    expect(events.at(-1)).toEqual({ type: "done", text: "Saved notes.txt." });
  });

  it("returns tool failure to the model and continues without claiming a successful write", async () => {
    let calls = 0;
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: write("denied-write", "hello"),
        },
        {
          expect(request) {
            expect(latestToolResult(request)).toMatchObject({ tool_call_id: "denied-write" });
            expect(String(latestToolResult(request)?.content)).toContain("Fixture write denied");
          },
          response: { type: "text", text: "The file could not be saved." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          executeTool: async () => {
            calls++;
            throw new Error("Fixture write denied");
          },
        }),
      ),
    );
    server.assertComplete();
    expect(calls).toBe(1);
    expect(events.at(-1)).toEqual({ type: "done", text: "The file could not be saved." });
  });

  /** The reply limit a request asked for, as either chat-completions field carries it. */
  const replyLimit = (request: ModelEmulatorRequest | undefined) => {
    const body = (request ?? {}) as { max_tokens?: number; max_completion_tokens?: number };
    return body.max_tokens ?? body.max_completion_tokens;
  };
  const _cutWrite = (id: string) =>
    ({
      type: "tool",
      id,
      name: "write_file",
      arguments: { path: "notes.txt", content: "par" },
      finishReason: "length",
    }) as const;

  it("sends a tool result's image to the model with the result, as the AI SDK does", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "tool",
            id: "shot",
            name: "write_file",
            arguments: { path: "a", content: "b" },
          },
        },
        {
          expect(request) {
            const index = request.messages.findIndex((message) => message.role === "tool");
            expect(request.messages[index]).toMatchObject({ tool_call_id: "shot" });
            expect(String(request.messages[index]?.content)).toContain(ONE_PIXEL_PNG);
            expect(request.messages[index + 1]?.role).not.toBe("user");
          },
          response: { type: "text", text: "Seen." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(
          { ...server.model, acceptsImages: true },
          {
            executeTool: async () => ({
              content: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
            }),
          },
        ),
      ),
    );
    server.assertComplete();
    expect(events.at(-1)).toEqual({ type: "done", text: "Seen." });
  });

  it("answers a page revision's or meeting answer's one-shot request: no tools, no history, its own reply limit", async () => {
    const server = await startModelEmulator({
      steps: [{ expect() {}, response: { type: "text", text: '{"answer":"Friday"}' } }],
    });
    cleanups.push(() => server.close());
    const id = `meeting-answer:${randomUUID()}`;
    const request = runRequest(
      { ...server.model, maxTokens: 640 },
      { runId: id, threadId: id, conversation: undefined, tools: [], allowSilentEmpty: true },
    );
    const events = await collect((await agentRuntimeUnderTest()).run(request));
    server.assertComplete();
    expect(toolNames(server.requests[0]!)).toEqual([]);
    expect(replyLimit(server.requests[0])).toBe(640);
    expect(events.at(-1)).toEqual({ type: "done", text: '{"answer":"Friday"}' });
  });

  it("stops calling tools at the turn's tool-call limit and says so", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "1");
    cleanups.push(async () => {
      vi.unstubAllEnvs();
    });
    const server = await startModelEmulator({
      steps: [
        { expect() {}, response: write("one", "a") },
        { expect() {}, response: write("two", "b") },
      ],
    });
    cleanups.push(() => server.close());
    const written: unknown[] = [];
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          executeTool: async (_name, args) => {
            written.push(args.content);
            return { ok: true };
          },
        }),
      ),
    );
    server.assertComplete();
    expect(written).toEqual(["a"]);
    const done = events.at(-1);
    expect(done?.type).toBe("done");
    expect(done && "text" in done ? done.text : "").toContain(toolCallBudgetExceededMessage(1));
  });

  it("pauses at a tool waiting for approval and resumes the same turn with the answer", async () => {
    const server = await startModelEmulator({
      steps: [
        { expect() {}, response: write("gated", "hello") },
        {
          expect(request) {
            expect(latestToolResult(request)).toMatchObject({ tool_call_id: "gated" });
            expect(String(latestToolResult(request)?.content)).toContain("Approved and saved.");
          },
          response: { type: "text", text: "Saved after approval." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const runtime = await agentRuntimeUnderTest();
    let checkpoint: string | undefined;
    let calls = 0;
    const first = runRequest(server.model, {
      // Approved, the executor runs the paused call again, and this time it goes through.
      executeTool: async () => (++calls === 1 ? approvalPausedToolResult() : "Approved and saved."),
      onCheckpoint: async (capture) => {
        checkpoint = capture();
      },
    });
    await collect(runtime.run(first));
    expect(server.requests).toHaveLength(1);
    expect(checkpoint).toBeDefined();
    const events = await collect(
      runtime.run({
        ...first,
        runId: randomUUID(),
        turnCheckpoint: checkpoint,
      }),
    );
    server.assertComplete();
    expect(calls).toBe(2);
    expect(events.at(-1)).toEqual({ type: "done", text: "Saved after approval." });
  });

  const twoCalls = (first: string, second: string) =>
    ({
      type: "tools",
      calls: [first, second].map((name, index) => ({
        id: `call-${index}`,
        name,
        arguments:
          name === "remember" ? { operations: [] } : { path: "notes.txt", content: "hello" },
      })),
    }) as const;
  /** A tool both runtimes run in order with the rest of its batch. */
  const rememberTool: ConnectorTool = {
    name: "remember",
    description: "Update memory",
    inputSchema: { type: "object", properties: { operations: { type: "array" } } },
  };

  it("runs a batch holding a sequential tool in order, and skips its tail after a pause", async () => {
    const server = await startModelEmulator({
      steps: [{ expect() {}, response: twoCalls("remember", "write_file") }],
    });
    cleanups.push(() => server.close());
    const executed: string[] = [];
    await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          tools: [rememberTool, writeTool],
          executeTool: async (name) => {
            executed.push(name);
            // A call run beside it would start meanwhile.
            await flush();
            return approvalPausedToolResult();
          },
        }),
      ),
    );
    server.assertComplete();
    expect(executed).toEqual(["remember"]);
  });

  it("skips a call that starts once a question holds the turn's pause, running and reporting nothing", async () => {
    const askUser = builtinAgentTools.find((tool) => tool.name === "ask_user")!;
    const question = { question: "Which one?", options: ["A", "B"] };
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "tools",
            calls: [{ id: "ask", name: "ask_user", arguments: question }, write("write", "hi")],
          },
        },
      ],
    });
    cleanups.push(() => server.close());
    const executed: string[] = [];
    const completed: string[] = [];
    await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          tools: [askUser, writeTool],
          executeTool: async (name) => void executed.push(name),
          onToolCompleted: ({ name }) => void completed.push(name),
        }),
      ),
    );
    expect(executed).toEqual([]);
    expect(completed).toEqual(["ask_user"]);
  });

  it.each([
    ["before", ["search", "approve"]],
    ["after", ["approve", "search"]],
  ])(
    "gives the model a call's result made %s a sibling paused for approval, though the app stops reading at the pause",
    async (_order, order) => {
      const calls = order.map((content) => ({
        id: content,
        name: "write_file",
        arguments: { path: "notes.txt", content },
      }));
      const server = await startModelEmulator({
        steps: [
          { expect() {}, response: { type: "tools", calls } },
          {
            expect(request) {
              const results = request.messages.filter((message) => message.role === "tool");
              const search = results.find((result) => result.tool_call_id === "search");
              expect(JSON.parse(String(search?.content))).toEqual({ found: "mastra.ai" });
            },
            response: { type: "text", text: "Found it, and saved." },
          },
        ],
      });
      cleanups.push(() => server.close());
      const runtime = await agentRuntimeUnderTest();
      // As run-turn does: the app's run signal, which aborts every running tool once the turn stops
      // reading, and that stops reading at the first event after a call paused for approval.
      let run = new AbortController();
      let paused = false;
      let checkpoint: string | undefined;
      const approvals = { count: 0 };
      let searches = 0;
      const first = runRequest(server.model, {
        executeTool: async (_name, args) => {
          const signal = run.signal;
          if ((args as { content: string }).content === "approve") {
            approvals.count += 1;
            if (approvals.count > 1) return "Approved and saved.";
            paused = true;
            return approvalPausedToolResult();
          }
          // A web search: slower than the pause, and aborted with the run.
          searches += 1;
          await flush();
          signal.throwIfAborted();
          return { found: "mastra.ai" };
        },
        onCheckpoint: async (capture) => {
          checkpoint ??= capture();
        },
      });
      for await (const _event of runtime.run(first)) {
        if (paused) {
          run.abort();
          break;
        }
      }
      expect(checkpoint).toBeDefined();
      run = new AbortController();
      const events = await collect(
        runtime.run({ ...first, runId: randomUUID(), turnCheckpoint: checkpoint }),
      );
      server.assertComplete();
      expect(approvals.count).toBe(2);
      expect(searches).toBe(1);
      expect(events.at(-1)).toEqual({ type: "done", text: "Found it, and saved." });
    },
  );

  it("never hands a turn back when its process stops: the turn runs on or ends there", async () => {
    const server = await startModelEmulator({
      steps: [
        { expect() {}, response: write("before-stop", "hello") },
        {
          expect(request) {
            expect(latestToolResult(request)).toMatchObject({ tool_call_id: "before-stop" });
          },
          response: { type: "text", text: "Saved." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const stopping = new AbortController();
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          yieldSignal: stopping.signal,
          executeTool: async () => {
            stopping.abort();
            return { ok: true };
          },
        }),
      ),
    );
    server.assertComplete();
    expect(events.some((event) => event.type === "yielded")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "done", text: "Saved." });
  });

  it("finds a held-back tool with search_tools and runs it", async () => {
    const heldBack = builtinAgentTools.find((tool) => tool.name === "list_secrets")!;
    const server = await startModelEmulator({
      steps: [
        {
          expect(request) {
            expect(toolNames(request)).toContain("search_tools");
            expect(toolNames(request)).not.toContain(heldBack.name);
          },
          response: {
            type: "tool",
            id: "find",
            name: "search_tools",
            arguments: { query: heldBack.name },
          },
        },
        {
          expect(request) {
            expect(String(latestToolResult(request)?.content)).toContain(heldBack.name);
          },
          response: {
            type: "tool",
            id: "use",
            name: heldBack.name,
            arguments: {},
          },
        },
        {
          expect(request) {
            expect(latestToolResult(request)).toMatchObject({ tool_call_id: "use" });
            expect(String(latestToolResult(request)?.content)).toContain("No secrets saved.");
          },
          response: { type: "text", text: "There are no secrets." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const ran: string[] = [];
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          tools: [writeTool, heldBack],
          executeTool: async (name) => {
            ran.push(name);
            return "No secrets saved.";
          },
        }),
      ),
    );
    server.assertComplete();
    expect(ran).toEqual([heldBack.name]);
    expect(events.at(-1)).toEqual({ type: "done", text: "There are no secrets." });
  });

  it("runs a connector tool find_tool found through its connector's catalog", async () => {
    const heldBack = builtinAgentTools.find((tool) => tool.name === "list_secrets")!;
    const catalog: ConnectorTool = {
      name: "crm_execute",
      description: "Run a CRM tool",
      inputSchema: { type: "object", properties: {} },
      route: { connectorId: "crm", toolName: "__catalog_execute" },
    };
    const found = { id: "crm_create", name: "crm_create", description: "Create a CRM record" };
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: { type: "tool", id: "find", name: "find_tool", arguments: { query: "crm" } },
        },
        {
          expect(request) {
            expect(String(latestToolResult(request)?.content)).toContain(found.id);
          },
          response: {
            type: "tool",
            id: "use",
            name: catalog.name,
            arguments: { id: found.id, arguments: { title: "Acme" } },
          },
        },
        {
          expect(request) {
            expect(String(latestToolResult(request)?.content)).toContain("Created.");
          },
          response: { type: "text", text: "Done." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const ran: unknown[] = [];
    await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          tools: [writeTool, heldBack, catalog],
          searchTools: async () => ({
            hits: [{ ...found, next: catalog.name, inputSchema: {} }],
          }),
          executeTool: async (name, args) => {
            ran.push([name, args]);
            return "Created.";
          },
        }),
      ),
    );
    server.assertComplete();
    expect(ran).toEqual([[catalog.name, { id: found.id, arguments: { title: "Acme" } }]]);
  });

  it("rejects a call whose arguments break the tool's schema, without running the tool", async () => {
    const heldBack = builtinAgentTools.find((tool) => tool.name === "list_secrets")!;
    let answered: unknown;
    const countTool: ConnectorTool = {
      name: "count_items",
      description: "Count items",
      inputSchema: {
        type: "object",
        properties: { count: { type: "integer" } },
        required: ["count"],
      },
    };
    const server = await startModelEmulator({
      steps: [
        {
          expect(request) {
            expect(toolNames(request)).toContain(countTool.name);
          },
          response: {
            type: "tool",
            id: "use",
            name: countTool.name,
            arguments: { count: "many" },
          },
        },
        {
          expect(request) {
            answered = latestToolResult(request);
          },
          response: { type: "text", text: "That call was invalid." },
        },
      ],
    });
    cleanups.push(() => server.close());
    const ran: string[] = [];
    await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(server.model, {
          tools: [countTool, heldBack],
          executeTool: async (name) => {
            ran.push(name);
            return "saved";
          },
        }),
      ),
    );
    expect(answered).toMatchObject({ tool_call_id: "use" });
    expect(String((answered as { content?: unknown } | undefined)?.content)).toMatch(
      /validation failed for count_items.*count: invalid/,
    );
    server.assertComplete();
    expect(ran).toEqual([]);
  });

  it("propagates a provider rejection without dispatching tools or emitting done", async () => {
    let calls = 0;
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: { type: "error", status: 400, message: "Fixture request rejected" },
        },
      ],
    });
    cleanups.push(() => server.close());
    const events: AgentRuntimeEvent[] = [];
    await expect(
      collect(
        (await agentRuntimeUnderTest()).run(
          runRequest(server.model, {
            executeTool: async () => {
              calls++;
              return {};
            },
          }),
        ),
        events,
      ),
    ).rejects.toThrow(/Fixture request rejected/);
    server.assertComplete();
    expect(calls).toBe(0);
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  it("asks again after an interrupted SSE response, then fails without emitting completion", async () => {
    const dropped = { expect() {}, response: { type: "disconnect", text: "Working" } } as const;
    // Mastra's default retry processor asks twice more.
    const server = await startModelEmulator({ steps: [dropped, dropped, dropped] });
    cleanups.push(() => server.close());
    const events: AgentRuntimeEvent[] = [];
    await expect(
      collect((await agentRuntimeUnderTest()).run(runRequest(server.model)), events),
    ).rejects.toThrow();
    server.assertComplete();
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(events.flatMap((event) => (event.type === "text" ? [event.text] : []))).toEqual(
      Array(3).fill("Working"),
    );
  });

  it("ends a turn stopped during a quiet HTTP stream as stopped, closing the provider connection", async () => {
    const opened = deferred();
    const closed = deferred();
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "hold",
            onOpen: opened.resolve,
            onClose: closed.resolve,
          },
        },
      ],
    });
    cleanups.push(() => server.close());
    const controller = new AbortController();
    const events: AgentRuntimeEvent[] = [];
    const work = collect(
      (await agentRuntimeUnderTest()).run(runRequest(server.model), {
        signal: controller.signal,
      }),
      events,
    );
    // Attach the rejection handler before aborting to avoid an unhandled rejection.
    const outcome = work.then(
      () => undefined,
      (error: unknown) => error,
    );
    await opened.promise;
    controller.abort();
    expect(await outcome).toBeUndefined();
    await closed.promise;
    server.assertComplete();
    expect(events.at(-1)).toEqual({ type: "done", text: "stopped" });
  });

  it("keeps two model connections and their responses isolated", async () => {
    const first = await startModelEmulator({
      modelId: "fixture-first",
      apiKey: "first-fixture-key",
      steps: [{ expect() {}, response: { type: "text", text: "First connection" } }],
    });
    const second = await startModelEmulator({
      modelId: "fixture-second",
      apiKey: "second-fixture-key",
      steps: [{ expect() {}, response: { type: "text", text: "Second connection" } }],
    });
    cleanups.push(
      () => first.close(),
      () => second.close(),
    );
    const runtime = await agentRuntimeUnderTest();
    const results = await Promise.all(
      [first, second].map((server) => collect(runtime.run(runRequest(server.model)))),
    );
    expect(results.map((events) => events.at(-1))).toEqual([
      { type: "done", text: "First connection" },
      { type: "done", text: "Second connection" },
    ]);
    first.assertComplete();
    second.assertComplete();
  });

  it("fails the call when the provider rejects a thinking signature, without asking again", async () => {
    const server = await startModelEmulator({
      steps: [
        {
          expect() {},
          response: {
            type: "error",
            status: 400,
            message: "messages.1.content.0: Invalid `signature` in `thinking` block",
          },
        },
      ],
    });
    cleanups.push(() => server.close());
    await expect(
      collect((await agentRuntimeUnderTest()).run(runRequest(server.model, { tools: [] }))),
    ).rejects.toThrow("Invalid `signature`");
    server.assertComplete();
  });

  it("sends the model's thinking level, and fails the call when the endpoint refuses it", async () => {
    const effort = (request: ModelEmulatorRequest) =>
      (request as { reasoning_effort?: string }).reasoning_effort;
    const server = await startModelEmulator({
      steps: [
        {
          expect: (request) => expect(effort(request)).toBe("high"),
          response: {
            type: "error",
            status: 400,
            message: "Invalid reasoning_effort: must be one of low, medium.",
          },
        },
      ],
    });
    cleanups.push(() => server.close());
    const model = { ...server.model, reasoning: true, thinkingLevel: "high" as const };
    await expect(
      collect((await agentRuntimeUnderTest()).run(runRequest(model, { tools: [] }))),
    ).rejects.toThrow("Invalid reasoning_effort");
    server.assertComplete();
  });

  it("ends the turn with an empty reply, asking neither again nor the backup", async () => {
    const primary = await startModelEmulator({
      steps: [{ expect() {}, response: { type: "text", text: "" } }],
    });
    const backup = await startModelEmulator({ modelId: "fixture-backup", steps: [] });
    cleanups.push(
      () => primary.close(),
      () => backup.close(),
    );
    const events = await collect(
      (await agentRuntimeUnderTest()).run(
        runRequest(primary.model, {
          tools: [],
          fallbackModels: [{ provider: backup.model.provider, id: backup.model.id }],
          resolveFallbackModel: async () => backup.model,
        }),
      ),
    );
    primary.assertComplete();
    backup.assertComplete();
    expect(backup.requests).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: "done", text: EMPTY_REPLY_TEXT });
  });

  it("fails the call when the server refuses it for its context window, without shrinking it", async () => {
    const message = "This model's maximum context length is 8192 tokens. Please reduce the length.";
    const server = await startModelEmulator({
      steps: [{ expect() {}, response: { type: "error", status: 400, message } }],
    });
    cleanups.push(() => server.close());
    const model = { ...server.model, provider: "openai-compatible", contextWindow: 128_000 };
    await expect(
      collect((await agentRuntimeUnderTest()).run(runRequest(model, { tools: [] }))),
    ).rejects.toThrow("maximum context length");
    server.assertComplete();
  });
});
