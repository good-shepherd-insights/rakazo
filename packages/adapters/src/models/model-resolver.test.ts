import type { AgentRunModel } from "@rakazo/adapter-kit";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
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

/** Calls the resolved model once over a fetch that records the request and answers nothing. */
async function send(
  config: AgentRunModel,
  prompt: Array<{ role: "user"; text: string }> = [{ role: "user", text: "hi" }],
): Promise<Sent> {
  let sent: Sent | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    sent = {
      url: request.url,
      headers: request.headers,
      body: text.startsWith("{") ? JSON.parse(text) : {},
    };
    throw SENT;
  };
  const model = (await modelEndpoint(config)).languageModel!(fetch);
  const failed = await model
    .doStream({
      prompt: prompt.map(({ role, text }) => ({ role, content: [{ type: "text", text }] })),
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

  it("calls Vertex AI's express endpoint with the key", async () => {
    const sent = await send({
      provider: "google-vertex",
      id: "gemini-4-hydrogen",
      apiKey: "v-key",
    });
    expect(sent.url).toBe(
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-4-hydrogen:streamGenerateContent?alt=sse",
    );
    expect(sent.headers.get("x-goog-api-key")).toBe("v-key");
  });

  it("offers Hydrogen with the reasoning levels Mastra lists, and no reply limit of its own", async () => {
    for (const provider of ["google", "google-vertex"]) {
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

  it("calls Amazon Bedrock's Converse stream with a Bedrock API key", async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    const sent = await send({
      provider: "amazon-bedrock",
      id: "amazon.nova-pro-v1:0",
      apiKey: "b",
    });
    expect(sent.url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-pro-v1%3A0/converse-stream",
    );
    expect(sent.headers.get("authorization")).toBe("Bearer b");
  });

  it("calls Amazon Bedrock with the host's Bedrock API key, which the SDK reads", async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "host-key");
    const sent = await send({ provider: "amazon-bedrock", id: "amazon.nova-pro-v1:0" });
    expect(sent.headers.get("authorization")).toBe("Bearer host-key");
  });

  it("calls Azure OpenAI at the host's resource, the model id naming the deployment", async () => {
    vi.stubEnv("AZURE_RESOURCE_NAME", "res");
    const sent = await send({ provider: "azure", id: "gpt-5", apiKey: "az" });
    expect(sent.url).toBe("https://res.openai.azure.com/openai/v1/responses?api-version=v1");
    expect(sent.headers.get("api-key")).toBe("az");
    expect(sent.body.model).toBe("gpt-5");
    expect(sent.body.store).toBe(false);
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

  it("calls a Cloudflare AI Gateway model at the connection's account and gateway", async () => {
    const sent = await send({
      provider: "cloudflare-ai-gateway",
      id: "anthropic/claude-haiku-4-5",
      apiKey: "cf",
      accountId: "acct",
      gatewayId: "gw",
    });
    expect(sent.url).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/compat/chat/completions");
    expect(sent.body.model).toBe("anthropic/claude-haiku-4-5");
  });

  it("refuses a Cloudflare model the connection saved no routing for", async () => {
    await expect(
      modelEndpoint({
        provider: "cloudflare-workers-ai",
        id: "@cf/openai/gpt-oss-20b",
        apiKey: "k",
      }),
    ).rejects.toThrow("Cloudflare Workers AI needs an account ID.");
  });

  it("calls a user's compatible server with its headers, through the guarded transport", async () => {
    const config = {
      provider: "openai-compatible",
      id: "llama3",
      baseUrl: "http://127.0.0.1:8000/v1",
      headers: { "X-Team": "blue" },
    };
    vi.stubEnv("MCP_ALLOW_PRIVATE_ENDPOINT", "true");
    await expect(send(config)).rejects.toThrow("Private model endpoints");
    const sent = await send({ ...config, allowPrivateEndpoint: true });
    expect(sent.url).toBe("http://127.0.0.1:8000/v1/chat/completions");
    expect(sent.headers.get("x-team")).toBe("blue");
  });

  it.each([
    ["a key", { apiKey: "ck" }],
    ["custom headers", { headers: { "X-Team": "blue" } }],
  ])(
    "refuses a stored compatible connection sending %s over public http at request time",
    async (_, secret) => {
      const config = {
        provider: "openai-compatible",
        id: "llama3",
        baseUrl: "http://models.example/v1",
        ...secret,
      };
      await expect(send(config)).rejects.toThrow("must use HTTPS");
    },
  );

  it("calls a compatible server's messages API at its /v1 root", async () => {
    const sent = await send({
      provider: "openai-compatible",
      id: "claude-opus-5-5",
      baseUrl: "https://models.example/v1",
      apiProtocol: "anthropic-messages",
      apiKey: "ck",
    });
    expect(sent.url).toBe("https://models.example/v1/messages");
    expect(sent.headers.get("x-api-key")).toBe("ck");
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
