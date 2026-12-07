import type { LanguageModel, MastraModelConfig } from "@mastra/core/llm";
import { resolveModelConfig } from "@mastra/core/llm";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { modelEndpoint } from "../../../models/model-resolver.js";
import { runProviderOptions } from "./mastra-thinking.js";

const SENT = new Error("request recorded");

/** The body a run's call at `level` sends, over a fetch that records it and answers nothing. */
async function send(config: AgentRunModel, thinkingLevel: AgentRunModel["thinkingLevel"]) {
  let body: Record<string, unknown> | undefined;
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    throw SENT;
  });
  const endpoint = await modelEndpoint(config);
  const model = (await resolveModelConfig(endpoint.router as MastraModelConfig)) as Extract<
    LanguageModel,
    { specificationVersion: "v2" }
  >;
  await model
    .doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      // As the Mastra runtime passes them to every call.
      maxOutputTokens: endpoint.model.maxTokens,
      providerOptions: runProviderOptions(endpoint, thinkingLevel) as Parameters<
        typeof model.doStream
      >[0]["providerOptions"],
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

  it("asks an OpenAI Responses model for the level's reasoning effort", async () => {
    const sent = await atLevel({ provider: "openai", id: "gpt-5", apiKey: "k" }, "high");
    expect(sent.body.reasoning).toMatchObject({ effort: "high" });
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
