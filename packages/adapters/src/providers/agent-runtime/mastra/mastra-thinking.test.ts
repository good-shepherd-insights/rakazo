import type { AgentRunModel } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { modelEndpoint } from "../../../models/model-resolver.js";
import { runSettings } from "./mastra-thinking.js";

const SENT = new Error("request recorded");

/** The body a run's call at `level` sends, over a fetch that records it and answers nothing. */
async function send(config: AgentRunModel, level: AgentRunModel["thinkingLevel"]) {
  let body: Record<string, unknown> | undefined;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body));
    throw SENT;
  };
  const endpoint = await modelEndpoint(config);
  // Mastra spreads a run's `modelSettings` into each model call.
  await endpoint.languageModel!(fetch)
    .doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      ...runSettings(endpoint, level),
    })
    .then(undefined, () => undefined);
  if (!body) throw new Error("no request was sent");
  return { body };
}

describe("a run's thinking level", () => {
  const atLevel = (config: AgentRunModel, thinkingLevel: AgentRunModel["thinkingLevel"]) =>
    send(config, thinkingLevel);

  it("asks a budget-thinking Claude model for Mastra's budget at the level", async () => {
    const config = { provider: "anthropic", id: "claude-haiku-4-5", apiKey: "k" };
    const sent = await atLevel(config, "low");
    expect(sent.body.thinking).toEqual({ type: "enabled", budget_tokens: expect.any(Number) });
  });

  it("asks an adaptive Claude model for adaptive thinking at the level's effort", async () => {
    const config = { provider: "anthropic", id: "claude-opus-4-7", apiKey: "k" };
    const sent = await atLevel(config, "medium");
    expect(sent.body.thinking).toMatchObject({ type: "adaptive" });
    expect(sent.body.output_config).toMatchObject({ effort: "medium" });
  });

  it.each([
    ["minimax", "MiniMax-M3"],
    ["opencode-go", "minimax-m3"],
  ])(
    "asks %s's non-Claude %s on the Anthropic protocol for budget thinking",
    async (provider, id) => {
      const sent = await atLevel({ provider, id, apiKey: "k" }, "medium");
      expect(sent.body.thinking).toMatchObject({ type: "enabled" });
      expect(sent.body.output_config).toBeUndefined();
    },
  );

  it("asks a Claude model behind another host's Anthropic protocol for adaptive thinking", async () => {
    const config = { provider: "opencode", id: "claude-fable-5", apiKey: "k" };
    expect((await atLevel(config, "medium")).body.thinking).toMatchObject({ type: "adaptive" });
  });

  it("asks an OpenAI Responses model for the level's reasoning effort", async () => {
    const sent = await atLevel({ provider: "openai", id: "gpt-5", apiKey: "k" }, "high");
    expect(sent.body.reasoning).toMatchObject({ effort: "high" });
  });

  it("sends a compatible server the AI SDK's reasoning effort", async () => {
    const config = {
      provider: "openai-compatible",
      id: "thinker",
      baseUrl: "https://models.example/v1",
      apiKey: "ck",
      reasoning: true,
    };
    expect((await atLevel(config, "medium")).body.reasoning_effort).toBe("medium");
  });

  it("sends no effort to a model Mastra's registry lists no reasoning for", async () => {
    const config = { provider: "openai", id: "gpt-4o", apiKey: "k" };
    expect((await atLevel(config, "high")).body.reasoning).toBeUndefined();
  });

  it("sends no reply limit the connection did not set, so the provider's SDK fills its own", async () => {
    const config = { provider: "openai", id: "gpt-5", apiKey: "k" };
    expect((await atLevel(config, null)).body.max_output_tokens).toBeUndefined();
  });

  it("sends nothing at off, so the model's default applies", async () => {
    const config = { provider: "anthropic", id: "claude-opus-4-7", apiKey: "k" };
    expect((await atLevel(config, "off")).body.thinking).toBeUndefined();
  });

  it("sends a run's call within the model's reply limit", async () => {
    const config = { provider: "openai", id: "gpt-5", apiKey: "k", maxTokens: 1234 };
    expect((await atLevel(config, null)).body.max_output_tokens).toBe(1234);
  });
});
