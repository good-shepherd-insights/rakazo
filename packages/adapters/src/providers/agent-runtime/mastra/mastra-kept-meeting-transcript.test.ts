import type { MastraStorage } from "@mastra/core/storage";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { READ_MEETING_TRANSCRIPT } from "../../../meetings/meeting-chat.tool-definition.js";
import { MastraAgentRuntime, ofBot } from "./mastra-runtime.js";

type Part =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer P>
    ? P
    : never;
type Endpoint = Awaited<
  ReturnType<ConstructorParameters<typeof MastraAgentRuntime>[0]["resolveModel"]>
>;

const endpoint = {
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
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 4096,
  },
} as Endpoint;
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const textReply = (text: string): Part[] => [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: text },
  { type: "text-end", id: "t" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
];
const toolCall = (name: string, input: object): Part[] => [
  { type: "tool-call", toolCallId: `call-${name}`, toolName: name, input: JSON.stringify(input) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
];
const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
});
const readsMeeting = async () => ({
  kind: "agent_tool_result",
  details: { said: "MEETING-WORDS" },
  content: [{ type: "text", text: "MEETING-WORDS were said" }],
});

function runtimeReplying(...steps: Part[][]) {
  const model = new MockLanguageModelV4({
    doStream: steps.map((parts) => ({ stream: convertArrayToReadableStream<Part>(parts) })),
  });
  return new MastraAgentRuntime({
    resolveModel: async () => ({ ...endpoint, languageModel: () => model }),
  });
}

const request = (names: string[], overrides: Partial<AgentRunRequest> = {}) =>
  ({
    botId: "b",
    threadId: "t",
    runId: "r",
    prompt: "hi",
    instructions: "be brief",
    history: [],
    tools: names.map(tool),
    model: { provider: "test", id: "m" },
    executeTool: readsMeeting,
    conversation: true,
    ...overrides,
  }) as unknown as AgentRunRequest;

/** The run's store, which tests read as the runtime's own state. */
const storageOf = (runtime: MastraAgentRuntime) =>
  (runtime as unknown as { storage: MastraStorage }).storage;

async function collect(events: AsyncIterable<AgentRuntimeEvent>) {
  for await (const _event of events);
}

describe("a meeting transcript a Mastra run reads", () => {
  it("is not kept in its memory", async () => {
    const runtime = runtimeReplying(toolCall(READ_MEETING_TRANSCRIPT, {}), textReply("ok"));
    await collect(runtime.run(request([READ_MEETING_TRANSCRIPT])));
    const store = await storageOf(runtime).getStore("memory");
    const kept = await store!.listMessages({
      threadId: ofBot("t", "b", "local"),
      perPage: false,
    });
    expect(kept.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(kept.messages)).not.toContain("MEETING-WORDS");
  });
});

describe("a meeting transcript sent in a Mastra run's prompt", () => {
  it("is kept nowhere: no thread, no message, no paused state", async () => {
    // As meeting answers and spoken replies run it: the transcript is the prompt, with no tools,
    // and the run is not a conversation.
    const runtime = runtimeReplying(textReply('{"answer":"Friday"}'));
    const runs = (await storageOf(runtime).getStore("workflows"))!;
    const persisted = vi.spyOn(runs, "persistWorkflowSnapshot");
    const answer = request([], {
      threadId: "meeting-answer:1",
      runId: "meeting-answer:1",
      prompt: "MEETING-WORDS were said",
      conversation: undefined,
      allowSilentEmpty: true,
    });
    await collect(runtime.run(answer));
    const memory = (await storageOf(runtime).getStore("memory"))!;
    expect((await memory.listThreads({ perPage: false })).threads).toEqual([]);
    const thread = ofBot("meeting-answer:1", "b", "local");
    expect((await memory.listMessages({ threadId: thread, perPage: false })).messages).toEqual([]);
    expect(persisted).not.toHaveBeenCalled();
  });
});
