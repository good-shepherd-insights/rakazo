import type { AgentRunModel } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeModel } from "../../runtime/agent-runtime-factory.js";
import { modelEndpoint } from "../model-resolver.js";
import { StoredSignIn } from "./sign-in-refresh.js";

/** A JWT whose payload is `claims`; nothing checks its signature. */
const jwt = (claims: Record<string, unknown>) =>
  ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");

const SENT = new Error("request recorded");
const HOUR = 60 * 60 * 1000;

/** One signed request, as code-sdk's fetch sent it over the global fetch. */
async function sendSigned(config: AgentRunModel) {
  let sent: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    sent = { url: request.url, headers: request.headers, body: text ? JSON.parse(text) : {} };
    throw SENT;
  });
  // code-sdk's providers skip signing under a test runner; these runs sign as in production.
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "production");
  const endpoint = await modelEndpoint(config);
  // As Mastra resolves the run's model: here code-sdk's model for the sign-in.
  const model = await runtimeModel(endpoint);
  await model
    .doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
    .then(undefined, () => undefined);
  if (!sent) throw new Error("no request was sent");
  return sent;
}

/** A run's sign-in to `provider`, its token current, so its store never reads the database. */
function signedIn(provider: string, access: string, fields: Record<string, unknown> = {}) {
  const credential = { type: "oauth" as const, access, refresh: "r", expires: Date.now() + HOUR };
  const scope = { userId: "user-1", spaceId: "space-1" };
  const store = new StoredSignIn({} as never, {} as never, scope, "secret-1", provider, {
    ...credential,
    ...fields,
  });
  return { credential, store };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("a signed-in model's request", () => {
  it("calls ChatGPT's Codex backend as the Codex client does", async () => {
    const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
    const sent = await sendSigned({
      provider: "openai-codex",
      id: "gpt-6-sol",
      oauth: signedIn("openai-codex", access, { accountId: "acct-1" }),
    });
    expect(sent.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(sent.headers.get("authorization")).toBe(`Bearer ${access}`);
    expect(sent.headers.get("chatgpt-account-id")).toBe("acct-1");
    expect(sent.body).toMatchObject({
      model: "gpt-6-sol",
      store: false,
    });
  });

  it("calls Copilot's Claude models over its chat endpoint, as code-sdk does", async () => {
    const access = "tid=1;proxy-ep=proxy.business.githubcopilot.com";
    const sent = await sendSigned({
      provider: "github-copilot",
      id: "claude-sonnet-5.5",
      oauth: signedIn("github-copilot", access),
    });
    // code-sdk picks the Copilot host for the token.
    expect(sent.url).toMatch(/^https:\/\/api\.[\w.]*githubcopilot\.com\/chat\/completions$/);
    expect(sent.headers.get("authorization")).toBe(`Bearer ${access}`);
    expect(sent.headers.get("x-api-key")).toBeNull();
    expect(sent.headers.get("copilot-integration-id")).toBe("vscode-chat");
  });

  it("calls xAI with the sign-in's token", async () => {
    const sent = await sendSigned({
      provider: "xai",
      id: "grok-4.7",
      oauth: signedIn("xai", "xa-1"),
    });
    // code-sdk's xAI model speaks OpenAI-compatible chat.
    expect(sent.url).toBe("https://api.x.ai/v1/chat/completions");
    expect(sent.headers.get("authorization")).toBe("Bearer xa-1");
  });

  it("sends a Claude Pro/Max sign-in as Claude Code does", async () => {
    const sent = await sendSigned({
      provider: "anthropic",
      id: "claude-haiku-5-5",
      oauth: signedIn("anthropic", "sk-ant-oat01-token"),
    });
    expect(sent.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.headers.get("authorization")).toBe("Bearer sk-ant-oat01-token");
    expect(sent.headers.get("x-api-key")).toBeNull();
    expect(sent.headers.get("anthropic-beta")).toContain("oauth-2025-04-20");
    expect(sent.headers.get("anthropic-beta")).toContain("claude-code-20250219");
    expect(JSON.stringify(sent.body.system)).toContain("Claude Code");
  });

  it("refuses a sign-in for a provider Rakazo offers none for", async () => {
    await expect(
      modelEndpoint({
        provider: "openrouter",
        id: "openai/gpt-5",
        oauth: signedIn("openrouter", "t"),
      }),
    ).rejects.toThrow("offers no subscription sign-in for openrouter");
  });
});
