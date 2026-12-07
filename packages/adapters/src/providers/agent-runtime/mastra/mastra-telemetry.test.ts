import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { APICallError } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentRuntime, shutdownTelemetry } from "../../../runtime/agent-runtime-factory.js";
import type { RuntimeModelEndpoint } from "../../../runtime/runtime-model.js";
import type { Traces } from "../../../telemetry/traces.js";
import { MastraAgentRuntime } from "./mastra-runtime.js";

/** Prints every module the file named by the first argument loads, as resolved URLs. */
const LIST_LOADED_MODULES = `
import { registerHooks } from "node:module";
const loaded = [];
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    loaded.push(resolved.url);
    return resolved;
  },
});
await import(process.argv[1]);
console.log(JSON.stringify(loaded));
`;

// The Mastra instance loads its PostHog client module; the switch below keeps it from reporting.
it("loads no OpenTelemetry module with the Mastra runtime", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      LIST_LOADED_MODULES,
      fileURLToPath(new URL("./mastra-runtime.ts", import.meta.url)),
    ],
    { cwd: fileURLToPath(new URL("../../../..", import.meta.url)), maxBuffer: 64 * 1024 * 1024 },
  );
  const loaded: string[] = JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]");
  expect(loaded.some((url) => url.includes("/@mastra/core/"))).toBe(true);
  expect(loaded.filter((url) => /\/node_modules\/@opentelemetry\//.test(url))).toEqual([]);
  // It loads the runtime in a fresh Node process, which a loaded machine starts slowly.
}, 30_000);

it("turns Mastra's anonymous usage reporting off before it loads", async () => {
  delete process.env.MASTRA_TELEMETRY_DISABLED;
  const runtime = await createAgentRuntime("mastra");
  expect(runtime.describe().id).toBe("mastra");
  expect(process.env.MASTRA_TELEMETRY_DISABLED).toBe("1");
});

it("flushes the traces of the Mastra runtime it built as the process stops, quietly", async () => {
  const bodies: string[] = [];
  // The collector takes the export, then refuses it: shutting down still succeeds.
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url === "/v1/traces") bodies.push(body);
    response.writeHead(415).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  vi.stubEnv(
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  );
  try {
    const runtime = await createAgentRuntime("mastra");
    // The provider the factory handed the runtime, as its exporter gets it.
    const { traces } = (runtime as unknown as { options: { traces: Traces } }).options;
    (await traces.provider()).getTracer("fixture").startSpan("rakazo.agent.run").end();
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
    expect(bodies.join()).toContain("rakazo.agent.run");
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

describe("traces", () => {
  afterEach(() => vi.unstubAllEnvs());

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
      input: ["text"],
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

  /** A model that is refused once, then calls a tool, then answers. */
  function retriedToolTurn() {
    const finish = (unified: "tool-calls" | "stop"): Part => ({
      type: "finish",
      finishReason: { unified, raw: unified },
      usage,
    });
    const input = JSON.stringify({ q: "private question" });
    const replies: Part[][] = [
      [{ type: "tool-call", toolCallId: "c", toolName: "lookup", input }, finish("tool-calls")],
      [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "private answer" },
        { type: "text-end", id: "t" },
        finish("stop"),
      ],
    ];
    let calls = 0;
    return new MockLanguageModelV4({
      doStream: async () => {
        if (calls++ === 0)
          throw new APICallError({
            message: "overloaded",
            url: "http://127.0.0.1:1/v1/chat/completions",
            requestBodyValues: {},
            statusCode: 529,
            isRetryable: true,
          });
        return { stream: convertArrayToReadableStream<Part>(replies.shift()!) };
      },
    });
  }

  /** Runs that turn on a runtime whose spans go to memory, as they would go to the collector. */
  async function tracedTurn() {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.example.test:4318");
    const output = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: output })],
    });
    const model = retriedToolTurn();
    const runtime = new MastraAgentRuntime({
      resolveModel: async () => ({ ...endpoint, languageModel: () => model }),
      traces: { provider: async () => provider, shutdown: () => provider.shutdown() },
    });
    const request = {
      botId: "b",
      threadId: "t",
      runId: "r",
      routineId: "routine-1",
      prompt: "hi",
      instructions: "private instructions",
      history: [],
      tools: [{ name: "lookup", description: "private description", inputSchema: {} }],
      executeTool: async () => "private result",
      model: { provider: "test", id: "m" },
    } as unknown as AgentRunRequest;
    for await (const _ of runtime.run(request));
    return output.getFinishedSpans();
  }

  const ids = {
    "mastra.metadata.rakazo.bot.id": "b",
    "mastra.metadata.rakazo.run.id": "r",
    "mastra.metadata.rakazo.routine.id": "routine-1",
  };

  it("sends Mastra's own spans through the process's provider, each in the run's trace", async () => {
    const spans = await tracedTurn();
    const run = spans.find((span) => !span.parentSpanContext);
    expect(run?.name).toBe("invoke_agent Rakazo bot");
    expect(run?.attributes).toMatchObject({ ...ids, "mastra.span.type": "agent_run" });
    for (const span of spans) expect(span.spanContext().traceId).toBe(run?.spanContext().traceId);
    // One span per call Mastra makes: the refused first call failed, and Mastra made it again.
    const calls = spans.filter((span) => span.attributes["mastra.span.type"] === "model_inference");
    expect(calls.map((span) => span.status.code)).toEqual([
      SpanStatusCode.ERROR,
      SpanStatusCode.OK,
      SpanStatusCode.OK,
    ]);
    expect(calls[2]?.attributes).toMatchObject({
      ...ids,
      "gen_ai.operation.name": "chat",
      "mastra.span.type": "model_inference",
      "gen_ai.agent.id": "rakazo-bot",
      "gen_ai.agent.name": "Rakazo bot",
      "gen_ai.request.model": "mock-model-id",
      "gen_ai.provider.name": "mock-provider",
      "gen_ai.response.finish_reasons": ["stop"],
      "gen_ai.usage.input_tokens": 10,
      "gen_ai.usage.output_tokens": 5,
      "gen_ai.usage.reasoning.output_tokens": 0,
      "gen_ai.usage.cache_read.input_tokens": 0,
      "gen_ai.usage.cache_creation.input_tokens": 0,
    });
  });

  it("sends no instructions, tool description, content or error text unless operators capture content", async () => {
    const spans = await tracedTurn();
    expect(spans.map((span) => span.name)).toContain("execute_tool lookup");
    const sent = JSON.stringify(
      spans.map(({ attributes, events, status }) => [attributes, events, status]),
    );
    expect(sent).not.toMatch(/private|overloaded/);
  });

  it("sends the prompt, reply and tool content when operators capture it", async () => {
    vi.stubEnv("OTEL_CAPTURE_CONTENT", "true");
    const spans = await tracedTurn();
    const tool = spans.find((span) => span.name === "execute_tool lookup");
    expect(tool?.attributes["gen_ai.tool.call.arguments"]).toContain("private question");
    expect(tool?.attributes["gen_ai.tool.call.result"]).toContain("private result");
    const last = spans
      .filter((span) => span.attributes["mastra.span.type"] === "model_inference")
      .at(-1);
    expect(last?.attributes["gen_ai.input.messages"]).toContain("private result");
    expect(last?.attributes["gen_ai.output.messages"]).toContain("private answer");
  });
});
