import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { createAgentRuntime } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createSpeechSummarizer } from "./speech-summary.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof import("@rakazo/db")>()),
  recordUsage: vi.fn(async () => undefined),
}));

/** An OpenAI-compatible endpoint that streams `text` back to every chat request. */
function streamingModel(text: string) {
  const chunk = (delta: unknown, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "summary",
      object: "chat.completion.chunk",
      created: 0,
      model: "fixture-model",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  const body = [
    chunk({ role: "assistant" }),
    chunk({ content: text }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ].join("");
  return vi.fn(
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
  );
}

describe("spoken reply summaries", () => {
  it("are produced on a Mastra deployment", async () => {
    // Mastra's model router calls the provider with the global fetch.
    const modelFetch = streamingModel("Short spoken summary.");
    vi.stubGlobal("fetch", modelFetch);
    const model: AgentRunRequest["model"] = {
      provider: "openai-compatible",
      id: "fixture-model",
      baseUrl: "http://127.0.0.1:9/v1",
      allowPrivateEndpoint: true,
    };
    const summarize = createSpeechSummarizer({
      prisma: {} as never,
      runtime: await createAgentRuntime("mastra"),
      resolveModel: async () => model,
    });
    const actor = { userId: "user-1", spaceId: "space-1" } as Actor;
    await expect(summarize(actor, "bot-1", "A long reply. ".repeat(80))).resolves.toBe(
      "Short spoken summary.",
    );
    expect(modelFetch).toHaveBeenCalledOnce();
  });
});
