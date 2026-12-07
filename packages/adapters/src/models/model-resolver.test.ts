import type { AgentRunModel } from "@rakazo/adapter-kit";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeModel } from "../runtime/agent-runtime-factory.js";
import { listModelCatalog } from "./catalog/catalog-listing.js";
import { catalogModel } from "./catalog/model-catalog.js";
import { modelEndpoint } from "./model-resolver.js";

/** One request as the provider's SDK sent it. */
interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const SENT = new Error("request recorded");

/** Calls the resolved model once, as Mastra resolves it, over a fetch that records the request. */
async function send(
  config: AgentRunModel,
  prompt: Array<{ role: "user"; text: string }> = [{ role: "user", text: "hi" }],
): Promise<Sent> {
  let sent: Sent | undefined;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    sent = {
      url: request.url,
      headers: request.headers,
      body: text.startsWith("{") ? JSON.parse(text) : {},
    };
    throw SENT;
  };
  vi.stubGlobal("fetch", fetch);
  const endpoint = await modelEndpoint(config);
  const model = await runtimeModel(endpoint);
  const failed = await model
    .doStream({
      prompt: prompt.map(({ role, text }) => ({ role, content: [{ type: "text", text }] })),
      // As Mastra passes the run's provider options to every call.
      providerOptions: endpoint.providerOptions as Parameters<
        typeof model.doStream
      >[0]["providerOptions"],
    })
    .then(
      () => new Error("the model answered"),
      (error: Error) => error,
    );
  if (!sent) throw failed;
  return sent;
}

afterEach(() => vi.unstubAllEnvs());

describe("each provider's request", () => {
  it("calls an OpenRouter chat model with the key", async () => {
    const sent = await send({ provider: "openrouter", id: "openai/gpt-5", apiKey: "sk-or" });
    expect(sent.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent.headers.get("authorization")).toBe("Bearer sk-or");
    expect(sent.body.model).toBe("openai/gpt-5");
  });

  it("routes an OpenRouter run to zero-retention endpoints when the connection asks", async () => {
    const config = { provider: "openrouter", id: "openai/gpt-5", apiKey: "sk-or" };
    expect((await send(config)).body.provider).toBeUndefined();
    const sent = await send({ ...config, zeroDataRetention: true });
    expect(sent.body.provider).toEqual({ zdr: true });
  });

  it("calls a model the person typed at the provider's host, as Mastra's registry describes it", async () => {
    const sent = await send({ provider: "openrouter", id: "vendor/typed-model-9", apiKey: "k" });
    expect(sent.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent.body.model).toBe("vendor/typed-model-9");
  });

  it("calls Gemini's own API with the key header", async () => {
    const sent = await send({ provider: "google", id: "gemini-4-hydrogen", apiKey: "g-key" });
    expect(sent.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse",
    );
    expect(sent.headers.get("x-goog-api-key")).toBe("g-key");
  });

  it("offers Hydrogen with the reasoning levels Mastra lists, and no reply limit of its own", async () => {
    for (const provider of ["google"]) {
      const id = "gemini-4-hydrogen";
      const entry = listModelCatalog().find(
        (model) => model.provider === provider && model.id === id,
      );
      const endpoint = await modelEndpoint({ provider, id, apiKey: "fake-key" });
      expect(endpoint.model.contextWindow).toBe(DEFAULT_MODEL_CONTEXT_WINDOW);
      expect(endpoint.model.maxTokens).toBeUndefined();
      expect(entry?.thinkingLevels).toEqual(["low", "medium", "high", "xhigh"]);
    }
    const limited = await modelEndpoint({
      provider: "google",
      id: "gemini-4-hydrogen",
      apiKey: "k",
      maxTokens: 2048,
      contextWindow: 1_000_000,
    });
    expect(limited.model).toMatchObject({ maxTokens: 2048, contextWindow: 1_000_000 });
  });

  it("asks OpenAI to keep no copy of a Responses exchange", async () => {
    const sent = await send({ provider: "openai", id: "gpt-5", apiKey: "k" });
    expect(sent.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.body.store).toBe(false);
  });

  it("calls Mistral's own API", async () => {
    const id = "mistral-large-latest";
    expect(catalogModel("mistral", id)).toBeDefined();
    const sent = await send({ provider: "mistral", id, apiKey: "m" });
    expect(sent.url).toBe("https://api.mistral.ai/v1/chat/completions");
    expect(sent.headers.get("authorization")).toBe("Bearer m");
  });

  it("calls a user's compatible server at its host with its headers", async () => {
    const sent = await send({
      provider: "openai-compatible",
      id: "llama3",
      baseUrl: "http://127.0.0.1:8000/v1",
      headers: { "X-Team": "blue" },
      allowPrivateEndpoint: true,
    });
    expect(sent.url).toBe("http://127.0.0.1:8000/v1/chat/completions");
    expect(sent.headers.get("x-team")).toBe("blue");
  });

  it("calls the operator's local server with its configured key", async () => {
    vi.stubEnv("RAKAZO_LOCAL_MODELS", "qwen3");
    vi.stubEnv("RAKAZO_LOCAL_MODELS_URL", "http://127.0.0.1:11500/v1");
    vi.stubEnv("RAKAZO_LOCAL_MODELS_API_KEY", "lk");
    const sent = await send({ provider: "local", id: "qwen3" });
    expect(sent.url).toBe("http://127.0.0.1:11500/v1/chat/completions");
    expect(sent.headers.get("authorization")).toBe("Bearer lk");
  });
});
