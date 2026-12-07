import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isChatModelId } from "../live-model.js";
import { modelEndpoint } from "../model-resolver.js";
import { liveCatalogEntry } from "./live-catalog.js";

afterEach(() => vi.unstubAllEnvs());

describe("a model id a person typed", () => {
  it("recomputes recommendations for live IDs instead of inheriting a sibling's flag", () => {
    expect(liveCatalogEntry("openai-codex", "gpt-6.1-sol")?.recommended).toBe(true);
    expect(liveCatalogEntry("openai-codex", "gpt-future-chat")?.recommended).toBe(false);
  });

  it("runs a typed model with the default window and Mastra's answer for its vendor", async () => {
    const typed = await modelEndpoint({ provider: "openrouter", id: "anthropic/claude-typed-9" });
    expect(typed.model.contextWindow).toBe(DEFAULT_MODEL_CONTEXT_WINDOW);
    expect(typed.model.maxTokens).toBeUndefined();
    // Mastra answers a gateway id it does not list from the vendor's data.
    const vendor = liveCatalogEntry("openrouter", "anthropic/claude-opus-5-5");
    expect(vendor).toMatchObject({ live: true, reasoning: true, images: true });
  });

  it.each([
    "text-embedding-3",
    "tts-1",
    "tts_1",
    "whisper-1",
    "transcribe",
    "gpt-audio",
    "gpt-realtime",
    "dall-e-3",
    "gpt-image-1",
    "moderation-latest",
    "rerank-3",
    "vendor/flux-dev",
    "imagen-4",
    "text-to-speech",
    "sora-2",
    "veo-3",
    "gemini-2.5-flash-image",
    "grok-2-image-1212",
    "mistral-ocr-latest",
    "davinci-002",
    "babbage-002",
    "gpt-3.5-turbo-instruct",
    "computer-use-preview",
  ])("filters non-chat id %s", (id) => expect(isChatModelId(id)).toBe(false));
  it.each([
    "gpt-future-chat",
    "vendor/llama-new",
    "deepseek-chat",
    "o9",
    "Mistral-7B-Instruct-v0.3",
    "grok-2-vision-1212",
  ])("allows chat id %s", (id) => expect(isChatModelId(id)).toBe(true));
});
