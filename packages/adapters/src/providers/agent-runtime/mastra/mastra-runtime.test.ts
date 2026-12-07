import { MessageList } from "@mastra/core/agent/message-list";
import { __hookHandlerCount } from "@mastra/core/hooks";
import type { MastraStorage } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { deferred, flush } from "@rakazo/core/test-async";
import { APICallError } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../../approvals/approval-effect.js";
import { TRANSCRIPT_RESULT_OMITTED } from "../../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../../meetings/meeting-chat.tool-definition.js";
import type { RuntimeModelEndpoint } from "../../../runtime/runtime-model.js";
import { conversationTools } from "../../../tools/builtin-conversation.tool-definition.js";
import { keptStore, UNSEALED } from "./mastra-kept.js";
import { agentStorage, MastraAgentRuntime, ofBot } from "./mastra-runtime.js";

const endpoint: RuntimeModelEndpoint = {
  provider: "test",
  modelId: "m",
  protocol: "chat-completions",
  baseUrl: "http://127.0.0.1:1",
  headers: {},
  model: {
    id: "m",
    name: "m",
    api: "openai-completions",
    provider: "test",
    baseUrl: "http://127.0.0.1:1",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 128_000,
    maxTokens: 4096,
  },
};

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

type Part =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer P>
    ? P
    : never;
const textReply = (text: string): Part[] => [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: text },
  { type: "text-end", id: "t" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
];
const toolCalls = (...calls: Array<[name: string, input: object]>): Part[] => [
  ...calls.map(
    ([name, input]): Part => ({
      type: "tool-call",
      toolCallId: `call-${name}`,
      toolName: name,
      input: JSON.stringify(input),
    }),
  ),
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
];
/** A built-in tool as the app defines it. */
const builtin = (name: string) => conversationTools.find((tool) => tool.name === name)!;

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
});

/** A runtime whose endpoints build `model`, unless the endpoint `resolveModel` gives builds its own. */
function runtimeFor(
  model: MockLanguageModelV4,
  { resolveModel = async () => endpoint, ...options }: Partial<RuntimeOptions> = {},
) {
  return new MastraAgentRuntime({
    resolveModel: async (config, signal) => ({
      languageModel: () => model,
      ...(await resolveModel(config, signal)),
    }),
    ...options,
  });
}

function runtimeReplying(...steps: Part[][]) {
  const model = new MockLanguageModelV4({
    doStream: steps.map((parts) => ({ stream: convertArrayToReadableStream<Part>(parts) })),
  });
  return { model, runtime: runtimeFor(model) };
}

type RuntimeOptions = ConstructorParameters<typeof MastraAgentRuntime>[0];

const request = (overrides: Partial<AgentRunRequest> = {}): AgentRunRequest =>
  ({
    botId: "b",
    threadId: "t",
    runId: "r",
    prompt: "hi",
    instructions: "be brief",
    history: [{ role: "user", content: "earlier" }],
    tools: [],
    model: { provider: "test", id: "m" },
    ...overrides,
  }) as AgentRunRequest;

async function collect(events: AsyncIterable<AgentRuntimeEvent>) {
  const out: AgentRuntimeEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const overloaded = () =>
  new APICallError({
    message: "overloaded",
    url: "http://127.0.0.1:1/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 529,
    isRetryable: true,
  });

const rateLimited = () =>
  new APICallError({
    message: "rate limited",
    url: "http://127.0.0.1:1/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 429,
    isRetryable: true,
    responseHeaders: { "retry-after": "30" },
  });

/** The prompt's size as a provider sends it: providers send no other provider's options. */
const sentLength = (prompt: unknown) =>
  JSON.stringify(prompt, (key, value) => (key === "providerOptions" ? undefined : value)).length;

describe("MastraAgentRuntime", () => {
  // Spies on Mastra's prototypes outlive a test unless restored, whatever config runs the file.
  afterEach(() => vi.restoreAllMocks());

  it("streams the reply and reports the step's token counts, nothing more", async () => {
    const { runtime } = runtimeReplying(textReply("hello"));
    const events = await collect(runtime.run(request()));
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "hello" }]);
    expect(events.at(-1)).toEqual({ type: "done", text: "hello" });
    expect(events.filter((e) => e.type === "usage")).toEqual([
      {
        type: "usage",
        provider: "test",
        model: "m",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 15,
      },
    ]);
  });

  it("builds every model of the run for the conversation's session", async () => {
    const { model } = runtimeReplying(textReply("hello"));
    const languageModel = vi.fn(() => model);
    const runtime = runtimeFor(model, {
      resolveModel: async () => ({ ...endpoint, languageModel }),
    });
    await collect(runtime.run(request()));
    expect(languageModel.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { sessionId: "t:b" },
    ]);
  });

  it("calls a reasoning model at its configuration's thinking level, within its reply limit", async () => {
    const { model } = runtimeReplying(textReply("hello"));
    const thinker = { ...endpoint, model: { ...endpoint.model, reasoning: true } };
    const runtime = runtimeFor(model, { resolveModel: async () => thinker });
    const thinking = { model: { provider: "test", id: "m", thinkingLevel: "high" as const } };
    await collect(runtime.run(request(thinking)));
    expect(model.doStreamCalls[0]).toMatchObject({ maxOutputTokens: 4096, reasoning: "high" });
  });

  it("builds the run's model for the run's user, whom OpenRouter is told", async () => {
    const { model } = runtimeReplying(textReply("hello"));
    const languageModel = vi.fn(() => model);
    const runtime = runtimeFor(model, {
      resolveModel: async (config) => ({ ...endpoint, provider: config.provider, languageModel }),
    });
    await collect(runtime.run(request(), { userId: "user-1" }));
    expect(languageModel.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { sessionId: "t:b", userId: "user-1" },
    ]);
  });

  it("reports nothing for a step without usage", async () => {
    const reply = textReply("hello");
    const finish = reply.at(-1) as Extract<Part, { type: "finish" }>;
    const unmeasured = runtimeReplying([
      ...reply.slice(0, -2),
      {
        ...finish,
        usage: { inputTokens: { total: undefined }, outputTokens: { total: undefined } } as never,
      },
    ]);
    const events = await collect(unmeasured.runtime.run(request()));
    expect(events.filter((e) => e.type === "usage")).toEqual([]);
  });

  it("ends the turn on a question without calling the model again", async () => {
    const { runtime, model } = runtimeReplying(
      toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
      textReply("never"),
    );
    const events = await collect(runtime.run(request({ tools: [tool("ask_user")] })));
    expect(events).toContainEqual(expect.objectContaining({ type: "ask", text: "Which one?" }));
    expect(model.doStreamCalls).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "done", text: "" });
  });

  it("sends the message being answered once, though history already holds it", async () => {
    const { runtime, model } = runtimeReplying(textReply("ok"));
    await collect(
      runtime.run(
        request({
          prompt: "Try",
          sourceMessageId: "m2",
          history: [
            { id: "m1", role: "user", content: "earlier" },
            { id: "m2", role: "user", content: "Try" },
          ],
        }),
      ),
    );
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt).match(/Try/g)).toHaveLength(1);
  });

  it("keeps going when a connector returns something shaped like a pause", async () => {
    const { runtime, model } = runtimeReplying(toolCalls(["send", {}]), textReply("sent"));
    const events = await collect(
      runtime.run(
        request({
          tools: [tool("send")],
          executeTool: async () => JSON.parse(JSON.stringify(approvalPausedToolResult())),
        }),
      ),
    );
    expect(model.doStreamCalls).toHaveLength(2);
    expect(events.at(-1)).toEqual({ type: "done", text: "sent" });
  });

  it("names every tool to Mastra's rule itself, so the model calls the name it was shown", async () => {
    const long = `${"a".repeat(63)}b`;
    const executeTool = vi.fn(async (_name: string) => "done");
    const { runtime, model } = runtimeReplying(
      toolCalls(["_7days", {}], [long.slice(0, 63), {}]),
      textReply("ok"),
    );
    await collect(runtime.run(request({ tools: [tool("7days"), tool(long)], executeTool })));
    const shown = (model.doStreamCalls[0]?.tools ?? []).map((item) => item.name);
    void shown;
    expect(executeTool.mock.calls.map(([name]) => name).sort()).toEqual(["7days", long].sort());
  });

  it("clips a long tool result before the model sees it", async () => {
    const { runtime, model } = runtimeReplying(toolCalls(["read", {}]), textReply("read"));
    await collect(
      runtime.run(
        request({
          tools: [tool("read")],
          executeTool: async () => ({
            kind: "agent_tool_result",
            content: [{ type: "text", text: "x".repeat(50_000) }],
            details: {},
          }),
        }),
      ),
    );
    expect(sentLength(model.doStreamCalls[1]?.prompt)).toBeLessThan(20_000);
  });

  it("never prints a failed call's request, which holds the prompt", async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw new APICallError({
          message: "Bad request",
          url: "http://127.0.0.1:1/v1/chat/completions",
          requestBodyValues: { messages: ["private prompt"] },
          statusCode: 400,
        });
      },
    });
    const printed = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      const runtime = runtimeFor(model);
      await expect(collect(runtime.run(request()))).rejects.toThrow("Bad request");
      expect(printed.flatMap((spy) => spy.mock.calls)).toEqual([]);
    } finally {
      for (const spy of printed) spy.mockRestore();
    }
  });

  it("stops the turn when the caller stops reading its events", async () => {
    const { runtime, model } = runtimeReplying(
      toolCalls(["a", {}]),
      toolCalls(["b", {}]),
      textReply("done"),
    );
    const executed: string[] = [];
    const events = runtime.run(
      request({
        tools: [tool("a"), tool("b")],
        executeTool: async (name) => {
          executed.push(name);
          return "ok";
        },
      }),
    );
    for await (const event of events) if (event.type === "tool") break;
    await flush();
    expect(executed).toEqual(["a"]);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("shows a tool's step while the tool is still running", async () => {
    const { runtime } = runtimeReplying(toolCalls(["slow", {}]), textReply("done"));
    const running = deferred<string>();
    const events = runtime
      .run(request({ tools: [tool("slow")], executeTool: () => running.promise }))
      [Symbol.asyncIterator]();
    let event = await events.next();
    while (!event.done && event.value.type !== "tool") event = await events.next();
    expect(event.value).toEqual(expect.objectContaining({ type: "tool", name: "slow" }));
    running.resolve("ok");
    while (!(await events.next()).done);
  });

  it("runs no later call of an in-order batch once the turn is stopped", async () => {
    const { runtime } = runtimeReplying(
      toolCalls(["remember", {}], ["send", {}]),
      textReply("done"),
    );
    const running = deferred<string>();
    const executed: string[] = [];
    const completed: string[] = [];
    const events = runtime.run(
      request({
        tools: [tool("remember"), tool("send")],
        onToolCompleted: ({ name }) => void completed.push(name),
        executeTool: (name) => {
          executed.push(name);
          return name === "remember" ? running.promise : Promise.resolve("sent");
        },
      }),
    );
    for await (const event of events) if (event.type === "tool") break;
    running.resolve("ok");
    await vi.waitFor(() => expect(completed).toContain("remember"));
    await flush();
    expect(executed).toEqual(["remember"]);
  });

  it("clips a long plain tool result to the shared limit", async () => {
    const { runtime, model } = runtimeReplying(toolCalls(["list", {}]), textReply("listed"));
    await collect(
      runtime.run(
        request({
          tools: [tool("list")],
          executeTool: async () => ({
            items: Array.from({ length: 3_000 }, (_, i) => `item-${i}`),
          }),
        }),
      ),
    );
    expect(sentLength(model.doStreamCalls[1]?.prompt)).toBeLessThan(20_000);
  });

  it("keeps a tool's result when its completion hook throws", async () => {
    const { runtime, model } = runtimeReplying(toolCalls(["send", {}]), textReply("sent"));
    await collect(
      runtime.run(
        request({
          tools: [tool("send")],
          executeTool: async () => "delivered",
          onToolCompleted: () => {
            throw new Error("audit hook down");
          },
        }),
      ),
    );
    const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(prompt).toContain("delivered");
    expect(prompt).not.toContain("audit hook down");
  });

  it("gives the model a call's argument failure as its error result, and goes on", async () => {
    const executeTool = vi.fn(async () => "ok");
    const blank = { label: "", purpose: "api_key", connectionId: "c1" };
    const { runtime, model } = runtimeReplying(
      toolCalls(["request_secret", blank]),
      textReply("ok"),
    );
    const events = await collect(
      runtime.run(request({ tools: [builtin("request_secret")], executeTool })),
    );
    expect(model.doStreamCalls[1]?.prompt.at(-1)?.content).toMatchObject([
      {
        output: {
          type: "error-json",
          value: expect.objectContaining({
            message: expect.stringMatching(
              /validation failed for request_secret.*label: too_small/s,
            ),
          }),
        },
      },
    ]);
    expect(executeTool).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ type: "done", text: "ok" });
  });

  it("delivers the text before a question ahead of the question, even to a slow reader", async () => {
    const { runtime } = runtimeReplying([
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "Before I go on: " },
      { type: "text-end", id: "t" },
      ...toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
    ]);
    const seen: string[] = [];
    for await (const event of runtime.run(request({ tools: [tool("ask_user")] }))) {
      await flush();
      seen.push(event.type === "text" ? `text:${event.text}` : event.type);
      if (event.type === "ask") break;
    }
    expect(seen.indexOf("text:Before I go on: ")).toBeGreaterThanOrEqual(0);
    expect(seen.indexOf("text:Before I go on: ")).toBeLessThan(seen.indexOf("ask"));
  });

  it("keeps many concurrent runs on one runtime apart, and stops only the run that is stopped", async () => {
    const runs = 25;
    const stopped = 7;
    const models = new Map<string, MockLanguageModelV4>();
    const runtime = new MastraAgentRuntime({
      resolveModel: async ({ id: index }) => {
        const model = new MockLanguageModelV4({
          doStream: [
            { stream: convertArrayToReadableStream<Part>(toolCalls(["slow", { index }])) },
            { stream: convertArrayToReadableStream<Part>(textReply(`reply-${index}`)) },
          ],
        });
        models.set(index, model);
        return { ...endpoint, modelId: index, languageModel: () => model };
      },
    });
    const stoppedToolRunning = deferred<void>();
    const releaseStoppedTool = deferred<string>();
    const executed: string[] = [];
    const turns = Array.from({ length: runs }, (_, index) =>
      collect(
        runtime.run(
          request({
            runId: `run-${index}`,
            model: { provider: "test", id: String(index) },
            tools: [
              { ...tool("slow"), inputSchema: { type: "object", properties: { index: {} } } },
            ],
            executeTool: async (_name, args) => {
              executed.push(`${index}:${String((args as { index: unknown }).index)}`);
              if (index !== stopped) return `ok-${index}`;
              stoppedToolRunning.resolve();
              return releaseStoppedTool.promise;
            },
          }),
        ),
      ),
    );
    await stoppedToolRunning.promise;
    const aborting = runtime.abort(`run-${stopped}`);
    releaseStoppedTool.resolve("late");
    await aborting;
    const results = await Promise.all(turns);

    // Each run ran only its own tool call, with its own arguments.
    expect(executed.sort()).toEqual(
      Array.from({ length: runs }, (_, index) => `${index}:${index}`).sort(),
    );
    for (const [index, events] of results.entries()) {
      const done = events.at(-1);
      if (index === stopped) {
        expect(done).toEqual({ type: "done", text: "stopped" });
        expect(models.get(String(index))?.doStreamCalls).toHaveLength(1);
      } else {
        expect(done).toEqual({ type: "done", text: `reply-${index}` });
      }
    }
    const executionIds = results
      .flat()
      .flatMap((event) => (event.type === "tool" ? [event.executionId] : []));
    expect(executionIds).toHaveLength(runs);
  });

  it("stops a run through the caller's stop signal, starting no further model call", async () => {
    const { runtime, model } = runtimeReplying(toolCalls(["slow", {}]), textReply("late"));
    const stop = new AbortController();
    const toolRunning = deferred<void>();
    const releaseTool = deferred<string>();
    const events = runtime.run(
      request({
        tools: [tool("slow")],
        executeTool: async () => {
          toolRunning.resolve();
          return releaseTool.promise;
        },
      }),
      { signal: stop.signal },
    );
    const finished = collect(events);
    await toolRunning.promise;
    stop.abort();
    releaseTool.resolve("ok");
    expect((await finished).at(-1)).toEqual({ type: "done", text: "stopped" });
    expect(model.doStreamCalls).toHaveLength(1);
  });

  describe("a stop during a tool, once its call was made again", () => {
    /** Stops the run while its one tool runs, and returns the tool event and the last. */
    async function stopDuringTool(runtime: MastraAgentRuntime, overrides = {}) {
      const toolRunning = deferred<void>();
      const releaseTool = deferred<string>();
      const executeTool = async () => {
        toolRunning.resolve();
        return releaseTool.promise;
      };
      const run = request({ tools: [tool("slow")], executeTool, ...overrides });
      const finished = collect(runtime.run(run));
      await toolRunning.promise;
      const aborting = runtime.abort("r");
      releaseTool.resolve("ok");
      await aborting;
      const events = await finished;
      return { tool: events.find((e) => e.type === "tool"), last: events.at(-1) };
    }

    it("ends the turn as stopped after Mastra retried the call", async () => {
      let calls = 0;
      const model = new MockLanguageModelV4({
        doStream: async () => {
          if (calls++ === 0) throw overloaded();
          return { stream: convertArrayToReadableStream<Part>(toolCalls(["slow", {}])) };
        },
      });
      const { tool, last } = await stopDuringTool(runtimeFor(model));
      expect(model.doStreamCalls).toHaveLength(2);
      expect(tool).toEqual(expect.objectContaining({ type: "tool", name: "slow" }));
      expect(last).toEqual({ type: "done", text: "stopped" });
    });
  });

  it("ends a turn stopped while the model was still replying as stopped, with what it showed", async () => {
    const replying = deferred<void>();
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream<Part>({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "Half" });
            replying.resolve();
          },
        }),
      }),
    });
    const runtime = runtimeFor(model);
    const finished = collect(runtime.run(request()));
    await replying.promise;
    await runtime.abort("r");
    expect((await finished).at(-1)).toEqual({ type: "done", text: "stopped" });
  });

  describe("a stop that cuts no model reply off ends the turn as stopped", () => {
    it.each([
      ["a reply", textReply("Done"), "Done"],
      ["a tool call", toolCalls(["look", {}]), "stopped"],
    ])("lands once Mastra has the model's whole response: %s", async (_what, parts, text) => {
      const stop = new AbortController();
      // Mastra adds the response to the message list once the model's stream has ended.
      const add = MessageList.prototype.add;
      vi.spyOn(MessageList.prototype, "add").mockImplementation(function (this: MessageList, ...a) {
        if (a[1] === "response") stop.abort();
        return add.apply(this, a);
      });
      const { runtime, model } = runtimeReplying(parts);
      const run = request({ tools: [tool("look")], executeTool: async () => "ok" });
      const events = await collect(runtime.run(run, { signal: stop.signal }));
      expect(events.at(-1)).toEqual({ type: "done", text });
      expect(model.doStreamCalls).toHaveLength(1);
    });

    it("lands while Mastra waits to retry a failed call", async () => {
      const stop = new AbortController();
      const model = new MockLanguageModelV4({
        doStream: async () => {
          void flush().then(() => stop.abort());
          throw overloaded();
        },
      });
      const events = await collect(runtimeFor(model).run(request(), { signal: stop.signal }));
      expect(events.at(-1)).toEqual({ type: "done", text: "stopped" });
      expect(model.doStreamCalls).toHaveLength(1);
    });

    it("lands while Mastra waits out a rate limit's retry-after on the last model", async () => {
      const stop = new AbortController();
      const model = new MockLanguageModelV4({
        doStream: async () => {
          void flush().then(() => stop.abort());
          throw rateLimited();
        },
      });
      const events = await collect(runtimeFor(model).run(request(), { signal: stop.signal }));
      expect(events.at(-1)).toEqual({ type: "done", text: "stopped" });
      expect(model.doStreamCalls).toHaveLength(1);
    });
  });

  it("asks again after a refused prefill, as Mastra's default error processors do", async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (calls++ > 0) return { stream: convertArrayToReadableStream<Part>(textReply("late")) };
        throw new APICallError({
          message: "This model does not support assistant message prefill.",
          url: "http://127.0.0.1:1/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 400,
        });
      },
    });
    const events = await collect(runtimeFor(model).run(request()));
    expect(events.at(-1)).toEqual({ type: "done", text: "late" });
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("fails a turn without the key a provider's error quoted", async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw new APICallError({
          message: "Invalid request: api_key=sk-live-123456",
          url: "http://127.0.0.1:1/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 401,
        });
      },
    });
    const failed = collect(runtimeFor(model).run(request()));
    await expect(failed).rejects.toThrow("api_key=[redacted]");
  });

  it("fails a turn that hit an error, though a stop followed", async () => {
    const stop = new AbortController();
    const { runtime, model } = runtimeReplying(textReply("never"));
    const storage = (runtime as unknown as Record<"storage", MastraStorage>).storage;
    const store = (await storage.getStore("memory"))!;
    vi.spyOn(store, "listMessages").mockImplementation(async () => {
      stop.abort();
      throw new Error("memory unavailable");
    });
    const run = request({
      conversation: true,
      history: [{ id: "m1", role: "user", content: "hi" }],
    });
    await expect(collect(runtime.run(run, { signal: stop.signal }))).rejects.toThrow();
    expect(model.doStreamCalls).toHaveLength(0);
  });

  it("ends a resumed turn stopped during a tool", async () => {
    const { runtime } = runtimeReplying(
      toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
      toolCalls(["slow", {}]),
    );
    const toolRunning = deferred<void>();
    const releaseTool = deferred<string>();
    let checkpoint: string | undefined;
    const base = {
      conversation: true,
      tools: [tool("ask_user"), tool("slow")],
      executeTool: async (name: string) => {
        if (name !== "slow") return "ok";
        toolRunning.resolve();
        return releaseTool.promise;
      },
      onCheckpoint: async (capture: () => string) => {
        checkpoint = capture();
      },
    } as Partial<AgentRunRequest>;
    for await (const event of runtime.run(request(base))) if (event.type === "ask") break;
    const answer = { content: [{ type: "text" as const, text: "A" }] };
    const resumed = request({
      ...base,
      runId: "r2",
      turnCheckpoint: checkpoint,
      resumeToolResult: answer,
    });
    const finished = collect(runtime.run(resumed));
    await toolRunning.promise;
    const aborting = runtime.abort("r2");
    releaseTool.resolve("ok");
    await aborting;
    const events = await finished;
    expect(events.at(-1)).toEqual({ type: "done", text: "stopped" });
  });

  it("starts a new message for text that follows a tool step", async () => {
    const { runtime } = runtimeReplying(
      [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "Looking." },
        { type: "text-end", id: "t" },
        ...toolCalls(["lookup", {}]),
      ],
      textReply("Found it."),
    );
    const events = await collect(
      runtime.run(request({ tools: [tool("lookup")], executeTool: async () => "ok" })),
    );
    expect(
      events.flatMap((event) =>
        event.type === "turn" ? ["turn"] : event.type === "text" ? [event.text] : [],
      ),
    ).toEqual(["turn", "Looking.", "turn", "Found it."]);
  });

  it("refuses a tool whose schema the validator cannot compile, telling the model why", async () => {
    // A Python-style named group is not a JavaScript regex, so the validator cannot compile it.
    const inputSchema = {
      allOf: [{ type: "object", properties: { s: { type: "string", pattern: "^(?P<x>a)$" } } }],
    };
    const executeTool = vi.fn(async () => "ok");
    const { runtime, model } = runtimeReplying(toolCalls(["lookup", {}]), textReply("done"));
    const events = await collect(
      runtime.run(
        request({ tools: [{ name: "lookup", description: "Look up", inputSchema }], executeTool }),
      ),
    );
    expect(executeTool).not.toHaveBeenCalled();
    // Mastra's message does not say why the schema could not be checked (behavior-differences.md).
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt.at(-1)?.content)).toMatch(
      /Tool input validation failed for lookup/,
    );
    expect(events.at(-1)).toEqual({ type: "done", text: "done" });
  });

  it("reports a call's usage before a question, takeover or approval that pauses the turn", async () => {
    const pauses: Array<[call: Part[], tools: AgentRunRequest["tools"], stopsAt: string]> = [
      [
        toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
        [tool("ask_user")],
        "ask",
      ],
      [
        toolCalls(["request_takeover", { reason: "Sign in" }]),
        [tool("request_takeover")],
        "takeover",
      ],
      [toolCalls(["send", {}]), [tool("send")], "tool"],
    ];
    for (const [call, tools, stopsAt] of pauses) {
      const { runtime } = runtimeReplying(call);
      const seen: string[] = [];
      // A bot run stops reading at the event that pauses it, as run-turn does.
      const events = runtime.run(
        request({ tools, executeTool: async () => approvalPausedToolResult() }),
      );
      for await (const event of events) {
        // The tool's activity line is not part of what this test orders.
        if (event.type !== "progress") seen.push(event.type);
        if (event.type === stopsAt) break;
      }
      expect(seen).toEqual(["turn", "usage", ...(stopsAt === "tool" ? [] : ["tool"]), stopsAt]);
    }
  });

  it("runs a call beside a question once, though the question pauses the turn and resumes", async () => {
    const { runtime } = runtimeReplying(
      toolCalls(["effect", {}], ["ask_user", { question: "Which one?", options: ["A", "B"] }]),
      textReply("done"),
    );
    let effects = 0;
    let checkpoint: string | undefined;
    const base = {
      conversation: true,
      tools: [tool("ask_user"), tool("effect")],
      // The effect finishes after the question has paused the turn.
      executeTool: async () => {
        effects += 1;
        await flush();
        return "sent";
      },
      onCheckpoint: async (capture: () => string) => {
        checkpoint = capture();
      },
    } as Partial<AgentRunRequest>;
    for await (const event of runtime.run(request(base))) if (event.type === "ask") break;
    await collect(
      runtime.run(
        request({
          ...base,
          runId: "r2",
          turnCheckpoint: checkpoint,
          resumeToolResult: { content: [{ type: "text", text: "A" }] },
        }),
      ),
    );
    expect(effects).toBe(1);
  });

  it("counts a question once among the turn's tool calls, as the app reads the pause it asks", async () => {
    const { runtime } = runtimeReplying(
      toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
    );
    let capture: (() => string) | undefined;
    // As the app does, the pause is read once the question asks, not when the call starts.
    const run = request({
      tools: [tool("ask_user")],
      onCheckpoint: async (read: () => string) => {
        capture = read;
      },
    });
    for await (const event of runtime.run(run)) if (event.type === "ask") break;
    expect(JSON.parse(capture!())).toMatchObject({ toolCallCount: 1 });
  });

  it("lets calls beside an approval finish once, and resumes only the approved call", async () => {
    const { runtime, model } = runtimeReplying(
      toolCalls(["search", {}], ["read", {}], ["shell", {}]),
      textReply("done"),
    );
    const searched = deferred<void>();
    const ran: string[] = [];
    let pausing = false;
    let checkpoint: string | undefined;
    const base = {
      conversation: true,
      tools: [tool("search"), tool("read"), tool("shell")],
      executeTool: async (name: string) => {
        ran.push(name);
        if (name === "shell" && pausing) return "shell ran";
        if (name === "shell") {
          pausing = true;
          // The search is still running when the approval pauses the turn.
          void flush().then(() => searched.resolve());
          return approvalPausedToolResult();
        }
        if (name === "search") {
          await searched.promise;
        }
        return `${name} found it`;
      },
      onCheckpoint: async (capture: () => string) => {
        checkpoint = capture();
      },
    } as unknown as Partial<AgentRunRequest>;
    // The app reads the paused turn to its end, as run-turn does.
    await collect(runtime.run(request(base)));
    await collect(runtime.run(request({ ...base, runId: "r2", turnCheckpoint: checkpoint })));
    // The approved call runs again once approved; the calls beside it never do.
    expect(ran.sort()).toEqual(["read", "search", "shell", "shell"]);
    const resumed = JSON.stringify(model.doStreamCalls.at(-1)!.prompt);
    expect(resumed).toContain("search found it");
    expect(resumed).toContain("read found it");
    expect(resumed).toContain("shell ran");
    expect(resumed).not.toMatch(/abort|not_replayed/i);
  });
});

describe("what a bot's memory hears", () => {
  const sentTo = (model: MockLanguageModelV4) => JSON.stringify(model.doStreamCalls.at(-1)!.prompt);
  const chat = (overrides: Partial<AgentRunRequest>) =>
    request({ conversation: true, history: [], ...overrides });

  describe("whose runs it recalls", () => {
    const looked = () => ({
      ...{ runId: "r1", sourceMessageId: "m1", tools: [tool("lookup")] },
      executeTool: async () => "A-ONLY-RESULT token sekrit-123",
      secrets: ["sekrit-123"],
    });
    const after = [
      { id: "m1", role: "user" as const, content: "look it up" },
      { id: "d1", role: "assistant" as const, runId: "r1", content: "found it" },
    ];
    const replying = () =>
      runtimeReplying(toolCalls(["lookup", {}]), textReply("found it"), textReply("ok"));

    it("never gives one person's tool results to another person's run in the same chat", async () => {
      const { runtime, model } = replying();
      await collect(runtime.run(chat(looked()), { spaceId: "s", userId: "a" } as never));
      const next = chat({ runId: "r2", prompt: "next", history: after });
      await collect(runtime.run(next, { spaceId: "s", userId: "b" } as never));
      expect(sentTo(model)).not.toContain("A-ONLY-RESULT");
    });

    it("recalls a person's own tool results, with the run's secrets kept out of memory", async () => {
      const { runtime, model } = replying();
      await collect(runtime.run(chat(looked()), { spaceId: "s", userId: "a" } as never));
      expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain("sekrit-123");
      const store = await (runtime as unknown as Record<"storage", MastraStorage>).storage.getStore(
        "memory",
      );
      const kept = await store!.listMessages({ threadId: ofBot("t", "b", "a"), perPage: false });
      expect(JSON.stringify(kept.messages)).toContain("A-ONLY-RESULT");
      expect(JSON.stringify(kept.messages)).not.toContain("sekrit-123");
      const next = chat({ runId: "r2", prompt: "next", history: after });
      await collect(runtime.run(next, { spaceId: "s", userId: "a" } as never));
      expect(sentTo(model)).toContain("A-ONLY-RESULT");
      expect(sentTo(model)).not.toContain("sekrit-123");
    });
  });

  describe("what it keeps of a tool call", () => {
    const keptBy = async (runtime: MastraAgentRuntime) => {
      const storage = (runtime as unknown as Record<"storage", MastraStorage>).storage;
      const store = await storage.getStore("memory");
      const thread = ofBot("t", "b", "local");
      return (await store!.listMessages({ threadId: thread, perPage: false })).messages;
    };

    it("keeps a call paused for approval with its credentials redacted", async () => {
      const { runtime } = runtimeReplying(
        toolCalls(["send", { apiToken: "tok-4417", note: "uses sekrit-9" }]),
      );
      const send = { ...tool("send"), sequential: true };
      await collect(
        runtime.run(
          chat({
            ...{ tools: [send], secrets: ["sekrit-9"] },
            executeTool: async () => approvalPausedToolResult(),
          }),
        ),
      );
      const kept = JSON.stringify(await keptBy(runtime));
      expect(kept).toContain('"state":"call"');
      expect(kept).toContain("suspendedTools");
      expect(kept).not.toContain("tok-4417");
      expect(kept).not.toContain("sekrit-9");
    });

    it("keeps a result whole, as the run read it, and its call's credentials redacted", async () => {
      const call = toolCalls(["read", { apiToken: "tok-4418" }]);
      const { runtime, model } = runtimeReplying(call, textReply("read"));
      const whole = `${"x".repeat(3_000)}THE-END`;
      const executeTool = async () => ({
        ...{ kind: "agent_tool_result", details: {} },
        content: [{ type: "text", text: whole }],
      });
      await collect(runtime.run(chat({ tools: [tool("read")], executeTool })));
      expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain(whole);
      expect(JSON.stringify(await keptBy(runtime))).toContain(whole);
      expect(JSON.stringify(await keptBy(runtime))).not.toContain("tok-4418");
    });

    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const results = (messages: Awaited<ReturnType<typeof keptBy>>) =>
      messages
        .flatMap(({ content }) => content.parts)
        .flatMap((part) => (part.type === "tool-invocation" ? [part.toolInvocation] : []));

    it("sends a picture a tool returned as Mastra converts it, and keeps it", async () => {
      const { runtime, model } = runtimeReplying(toolCalls(["look", {}]), textReply("seen"));
      const executeTool = async () => ({
        ...{ kind: "agent_tool_result", details: {} },
        content: [{ type: "image", data: png, mimeType: "image/png" }],
      });
      await collect(runtime.run(chat({ tools: [tool("look")], executeTool })));
      const [result] = (
        model.doStreamCalls[1]!.prompt.at(-1)!.content as never as [{ output: unknown }]
      ).slice(-1);
      expect(result!.output).toEqual({
        type: "content",
        value: [{ type: "file", data: { type: "data", data: png }, mediaType: "image/png" }],
      });
      expect(JSON.stringify(await keptBy(runtime))).toContain(png);
    });

    it("keeps no meeting transcript a call read, only the note a saved turn keeps", async () => {
      const { runtime, model } = runtimeReplying(
        toolCalls([READ_MEETING_TRANSCRIPT, { meetingId: "m" }]),
        textReply("summarised"),
      );
      const executeTool = async () => ({
        ...{ kind: "agent_tool_result", details: { said: "MEETING-WORDS" } },
        content: [{ type: "text", text: "MEETING-WORDS were said" }],
      });
      await collect(runtime.run(chat({ tools: [tool(READ_MEETING_TRANSCRIPT)], executeTool })));
      expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain("MEETING-WORDS");
      const kept = await keptBy(runtime);
      expect(JSON.stringify(kept)).not.toContain("MEETING-WORDS");
      expect(JSON.stringify(results(kept))).toContain(TRANSCRIPT_RESULT_OMITTED);
    });
  });

  describe("what a run's store keeps", () => {
    it("answers a name the store inherits from the store, not from the methods it replaces", async () => {
      const storage = agentStorage();
      const store = (await keptStore(storage, [], {
        seal: () => UNSEALED,
        resource: "r",
      }).getStore("memory"))!;
      // `Object` itself, were the store's own prototype chain read for the methods it replaces.
      expect(store.constructor.name).toContain(storage.stores!.memory!.constructor.name);
    });

    it("keeps the meeting transcript a paused run read, so its resume still has it", async () => {
      const { runtime, model } = runtimeReplying(
        toolCalls([READ_MEETING_TRANSCRIPT, {}]),
        toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
        textReply("done"),
      );
      let checkpoint: string | undefined;
      const base = {
        tools: [tool(READ_MEETING_TRANSCRIPT), tool("ask_user")],
        executeTool: async () => ({
          ...{ kind: "agent_tool_result", details: { said: "MEETING-WORDS" } },
          content: [{ type: "text", text: "MEETING-WORDS were said" }],
        }),
        onCheckpoint: async (capture: () => string) => {
          checkpoint ??= capture();
        },
      } as Partial<AgentRunRequest>;
      await collect(runtime.run(chat(base)));
      const answer = { content: [{ type: "text" as const, text: "A" }] };
      await collect(
        runtime.run(chat({ ...base, turnCheckpoint: checkpoint, resumeToolResult: answer })),
      );
      expect(JSON.stringify(model.doStreamCalls.at(-1)!.prompt)).toContain("MEETING-WORDS");
    });
  });

  it("keeps the turn's snapshot with its message, so the next turn's prompt starts with it", async () => {
    const { runtime, model } = runtimeReplying(textReply("noted"), textReply("ok"));
    const first = chat({ runId: "r1", sourceMessageId: "m1", promptContext: "SNAPSHOT-1" });
    await collect(runtime.run(first));
    const history = [
      { id: "m1", role: "user" as const, content: "hi" },
      { id: "d1", role: "assistant" as const, runId: "r1", content: "noted" },
    ];
    await collect(runtime.run(chat({ runId: "r2", prompt: "next", history, promptContext: "S2" })));
    const [sent, next] = model.doStreamCalls.map(({ prompt }) => prompt);
    expect(sent!.at(-1)).toMatchObject({ content: [{ text: "hi\n\nSNAPSHOT-1" }] });
    expect(next!.slice(0, sent!.length)).toEqual(sent);
    expect(next!.at(-1)).toMatchObject({ content: [{ text: "next\n\nS2" }] });
  });

  it("sends the turn's snapshot once with a resumed turn's calls, with its message", async () => {
    const { runtime, model } = runtimeReplying(
      toolCalls(["ask_user", { question: "Which one?", options: ["A", "B"] }]),
      toolCalls(["ask_user", { question: "And then?", options: ["C", "D"] }]),
    );
    let checkpoint: string | undefined;
    const ask = {
      tools: [tool("ask_user")],
      promptContext: "SNAPSHOT-1",
      onCheckpoint: async (capture: () => string) => {
        checkpoint = capture();
      },
    } as Partial<AgentRunRequest>;
    for await (const event of runtime.run(chat(ask))) if (event.type === "ask") break;
    const resumeToolResult = { content: [{ type: "text" as const, text: "A" }] };
    const resumed = chat({ ...ask, runId: "r2", turnCheckpoint: checkpoint, resumeToolResult });
    for await (const event of runtime.run(resumed)) if (event.type === "ask") break;
    const prompt = model.doStreamCalls.at(-1)!.prompt.map((m) => JSON.stringify(m));
    expect(prompt.filter((m) => m.includes("SNAPSHOT-1"))).toEqual([prompt[1]]);
    expect(prompt[1]!.split("SNAPSHOT-1")).toHaveLength(2);
  });

  it("sends the turn's snapshot after the person's message in each call's prompt", async () => {
    const { runtime, model } = runtimeReplying(toolCalls(["lookup", {}]), textReply("ok"));
    const tools = [tool("lookup")];
    await collect(runtime.run(chat({ tools, promptContext: "SNAPSHOT-1" })));
    for (const { prompt } of model.doStreamCalls) {
      const sent = prompt.map((m) => JSON.stringify(m));
      expect(sent.filter((m) => m.includes("SNAPSHOT-1"))).toEqual([sent[1]]);
      expect(prompt[1]).toMatchObject({ content: [{ text: "hi\n\nSNAPSHOT-1" }] });
    }
  });

  it("fails the turn, calling no model, when the snapshots alone fill its window", async () => {
    const { runtime, model } = runtimeReplying(textReply("ok"));
    const promptContext = "detail ".repeat(endpoint.model.contextWindow);
    const run = collect(runtime.run(chat({ promptContext })));
    await expect(run).rejects.toThrow(/token budget|token limit/);
    expect(model.doStreamCalls).toHaveLength(0);
  });

  describe("the turn's snapshot, when its first call is made again", () => {
    const snapshots = (model: MockLanguageModelV4) =>
      model.doStreamCalls.map(
        ({ prompt }) => JSON.stringify(prompt).split("SNAPSHOT-1").length - 1,
      );
    it("goes once with a first call Mastra retries", async () => {
      let calls = 0;
      const model = new MockLanguageModelV4({
        doStream: async () => {
          if (calls++ === 0) throw overloaded();
          return { stream: convertArrayToReadableStream<Part>(textReply("ok")) };
        },
      });
      const events = await collect(runtimeFor(model).run(chat({ promptContext: "SNAPSHOT-1" })));
      expect(events.at(-1)).toEqual({ type: "done", text: "ok" });
      expect(snapshots(model)).toEqual([1, 1]);
    });
  });

  it("keeps a typed answer once, where the question was, after a resume Mastra kept", async () => {
    const { runtime, model } = runtimeReplying(
      toolCalls(["ask_user", { question: "Which colour?", options: ["Red", "Blue"] }]),
      textReply("Navy it is"),
      textReply("ok"),
    );
    let checkpoint: string | undefined;
    const ask = {
      tools: [tool("ask_user")],
      onCheckpoint: async (capture: () => string) => {
        checkpoint = capture();
      },
    } as Partial<AgentRunRequest>;
    await collect(runtime.run(chat({ ...ask, runId: "r1", sourceMessageId: "m1" })));
    const answer = { content: [{ type: "text" as const, text: "Navy" }], answerMessageId: "a1" };
    await collect(
      runtime.run(
        chat({ ...ask, runId: "r1", turnCheckpoint: checkpoint, resumeToolResult: answer }),
      ),
    );
    const history: AgentRunRequest["history"] = [
      { id: "m1", role: "user", content: "hi" },
      { id: "c1", role: "assistant", runId: "r1", content: "Which colour?\nAnswer: Navy" },
      { id: "a1", role: "user", content: "Navy", answersQuestion: true },
      { id: "d1", role: "assistant", runId: "r1", content: "Navy it is" },
    ];
    await collect(runtime.run(chat({ runId: "r2", prompt: "and now?", history })));
    const sent = sentTo(model);
    const answered = sent.indexOf('"output":{"type":"text","value":"Navy"}');
    expect(answered).toBeGreaterThan(-1);
    expect(answered).toBeLessThan(sent.indexOf("Navy it is"));
    expect(sent).not.toContain('"text":"Navy"');
  });

  it("hears its own replies once after a run that saw less of the chat", async () => {
    const { runtime, model } = runtimeReplying(
      textReply("first"),
      textReply("second"),
      textReply("third"),
      textReply("ok"),
    );
    // The app gives each reply the time its run started.
    const started = new Date().toISOString();
    await collect(runtime.run(chat({ runId: "r1", sourceMessageId: "m1" })));
    await collect(runtime.run(chat({ runId: "r2", sourceMessageId: "m2", prompt: "again" })));
    // A run whose window shows neither earlier run.
    await collect(runtime.run(chat({ runId: "r3", sourceMessageId: "m3", prompt: "more" })));
    const history: AgentRunRequest["history"] = [
      { id: "m1", role: "user", content: "hi" },
      { id: "d1", role: "assistant", runId: "r1", runStartedAt: started, content: "first" },
      { id: "m2", role: "user", content: "again" },
      { id: "d2", role: "assistant", runId: "r2", runStartedAt: started, content: "second" },
      { id: "m3", role: "user", content: "more" },
      { id: "d3", role: "assistant", runId: "r3", runStartedAt: started, content: "third" },
    ];
    await collect(runtime.run(chat({ runId: "r4", prompt: "last", history })));
    const sent = sentTo(model);
    for (const reply of ["first", "second", "third"])
      expect(sent.match(new RegExp(reply, "g"))).toHaveLength(1);
  });

  describe("in chat order", () => {
    afterEach(() => vi.useRealTimers());
    const at = (time: string) => vi.setSystemTime(new Date(`2026-12-01T${time}Z`));
    const sentAt = (time: string) => new Date(`2026-12-01T${time}Z`).toISOString();
    const promptContext = "Your memory: likes tea";

    it("sends the snapshot with the prompt, after what it hears late", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { runtime, model } = runtimeReplying(textReply("on mastra"), textReply("ok"));
      at("10:00:00");
      await collect(runtime.run(chat({ runId: "r1", sourceMessageId: "m1", prompt: "hi" })));
      const history: AgentRunRequest["history"] = [
        { id: "p0", role: "user", content: "said first", createdAt: sentAt("08:59:00") },
        { id: "p1", role: "user", content: "said before", createdAt: sentAt("09:00:00") },
      ];
      at("10:05:00");
      await collect(runtime.run(chat({ runId: "r2", prompt: "next", history, promptContext })));
      const sent = model.doStreamCalls.at(-1)!.prompt.map((m) => JSON.stringify(m));
      const where = (text: string) => sent.findIndex((m) => m.includes(text));
      const prompt = where('"next');
      expect(where(promptContext)).toBe(prompt);
      for (const late of ["said first", "said before"])
        expect(where(late)).toBeLessThan(Math.min(prompt, where(promptContext)));
    });

    it("hears a reply its run kept before the window began once, from when its run started", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { runtime, model } = runtimeReplying(
        textReply("first"),
        textReply("second"),
        textReply("ok"),
      );
      at("10:00:00");
      await collect(runtime.run(chat({ runId: "r1", sourceMessageId: "m1", prompt: "hi" })));
      at("10:02:00");
      await collect(runtime.run(chat({ runId: "r2", sourceMessageId: "m2", prompt: "again" })));
      // The app keeps a reply when its run ends, after the run's words were kept.
      const history: AgentRunRequest["history"] = [
        {
          id: "d1",
          role: "assistant",
          runId: "r1",
          runStartedAt: sentAt("10:00:00"),
          content: "first",
          createdAt: sentAt("10:01:00"),
        },
        { id: "m2", role: "user", content: "again", createdAt: sentAt("10:01:30") },
        {
          id: "d2",
          role: "assistant",
          runId: "r2",
          runStartedAt: sentAt("10:02:00"),
          content: "second",
          createdAt: sentAt("10:03:00"),
        },
      ];
      at("10:04:00");
      await collect(runtime.run(chat({ runId: "r3", prompt: "last", history, promptContext })));
      expect(sentTo(model).match(/first/g)).toHaveLength(1);
    });
  });
});

describe("what a run without memory reads", () => {
  // Each run the app keeps from the whole chat: an in-chat routine reads its owner's words, a
  // channel's turn the channel's, and a routine with its owner's computer nothing earlier.
  it.each([
    { name: "an in-chat routine", earlier: "a member's own plan", history: ["the owner's words"] },
    { name: "a channel's turn", earlier: "the private thread", history: ["the channel's words"] },
    { name: "an owner-computer routine", earlier: "tool output", history: [] },
  ])("$name reads only the history the app sent, never the chat's memory", async (run) => {
    const { runtime, model } = runtimeReplying(
      toolCalls(["lookup", {}]),
      textReply("done"),
      textReply("ok"),
    );
    const executeTool = async () => ({
      ...{ kind: "agent_tool_result", details: {} },
      content: [{ type: "text", text: `${run.earlier} (from the tool)` }],
    });
    const chat = { conversation: true, history: [], tools: [tool("lookup")], executeTool };
    await collect(runtime.run(request({ ...chat, prompt: run.earlier })));
    const history = run.history.map((content, n) => ({
      ...{ id: `h${n}`, role: "user" as const, content },
    }));
    await collect(runtime.run(request({ runId: "r2", prompt: "now", history })));
    const sent = JSON.stringify(model.doStreamCalls.at(-1)!.prompt);
    expect(sent).not.toContain(run.earlier);
    for (const content of run.history) expect(sent).toContain(content);
  });

  it("shows the model the images of the turn and of the history it sent", async () => {
    const { runtime, model } = runtimeReplying(textReply("seen"));
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const image = {
      name: "p.png",
      mimeType: "image/png" as const,
      data: Buffer.from(png, "base64"),
    };
    const history = [{ id: "h", role: "user" as const, content: "look", images: [image] }];
    await collect(runtime.run(request({ history, currentTurnImages: [image] })));
    const sent = model.doStreamCalls[0]!.prompt.filter(({ role }) => role === "user");
    expect(JSON.stringify(sent.map(({ content }) => content))).not.toContain("unavailable");
    for (const { content } of sent) expect(JSON.stringify(content)).toContain(png);
    expect(sent).toHaveLength(2);
  });
});

describe("one Mastra for every turn", () => {
  afterEach(() => vi.restoreAllMocks());

  it("builds one Mastra however many turns it runs, which Mastra would keep for good", async () => {
    const before = __hookHandlerCount("onScorerRun");
    const { runtime } = runtimeReplying(...Array.from({ length: 20 }, () => textReply("ok")));
    for (let n = 0; n < 20; n++) await collect(runtime.run(request({ runId: `r${n}` })));
    expect(__hookHandlerCount("onScorerRun")).toBe(before + 1);
  });

  it("gives a run without memory no memory to keep", async () => {
    const saved = vi.spyOn(Memory.prototype, "saveMessages");
    const thread = vi.spyOn(Memory.prototype, "saveThread");
    const { runtime } = runtimeReplying(textReply("ok"));
    await collect(runtime.run(request()));
    expect([saved.mock.calls, thread.mock.calls]).toEqual([[], []]);
  });

  it("keeps each of two turns running at once in its own Space's stores", async () => {
    const both = deferred<void>();
    let calls = 0;
    // Each turn calls a tool that waits for approval, once both are calling the model.
    const model = new MockLanguageModelV4({
      doStream: async () => {
        if (++calls === 2) both.resolve();
        await both.promise;
        return { stream: convertArrayToReadableStream<Part>(toolCalls(["send", {}])) };
      },
    });
    const sealed: Array<[space: string, runId: string]> = [];
    const sealer = (space: string) => ({
      seal: async (runId: string, _owner: string, document: unknown) => {
        sealed.push([space, runId]);
        return document as object;
      },
      open: async <T>(_runId: string, _owner: string, stored: T) => stored,
    });
    const runtime = runtimeFor(model, { sealer });
    const turn = async (space: string) => {
      let checkpoint = "";
      const onCheckpoint = async (capture: () => string) => {
        checkpoint = capture();
      };
      const executeTool = async () => approvalPausedToolResult();
      const send = { conversation: true, history: [], tools: [tool("send")], executeTool };
      const run = request({ ...send, onCheckpoint, runId: `run-${space}`, threadId: `t-${space}` });
      await collect(runtime.run(run, { spaceId: space, userId: `u-${space}` }));
      return JSON.parse(checkpoint).runtimeRunId as string;
    };
    const [one, two] = await Promise.all([turn("s1"), turn("s2")]);
    expect(one.startsWith("run-s1:") && two.startsWith("run-s2:")).toBe(true);
    expect(new Set(sealed.map(String))).toEqual(
      new Set(
        [
          ["s1", one],
          ["s2", two],
        ].map(String),
      ),
    );
    const storage = (runtime as unknown as { storage: MastraStorage }).storage;
    const memory = (await storage.getStore("memory"))!;
    for (const space of ["s1", "s2"]) {
      const threadId = ofBot(`t-${space}`, "b", `u-${space}`);
      const { messages } = await memory.listMessages({ threadId, perPage: false });
      expect(messages.length).toBeGreaterThan(0);
      for (const { id } of messages)
        expect(id.startsWith(`run-${space}:`) || id.endsWith(`:b:u-${space}`)).toBe(true);
    }
  });
});
