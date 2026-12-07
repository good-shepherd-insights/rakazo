import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelSignIns } from "./model-sign-ins.js";

const TOKEN_URL = "https://console.anthropic.com/v1/oauth/token";
const member = { userId: "u", spaceId: "w" };

/** Anthropic's token endpoint, answering every exchange; the requests it saw. */
function fakeTokenEndpoint() {
  const exchanges: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url !== TOKEN_URL) throw new Error(`unexpected request ${request.url}`);
    exchanges.push((await request.json()) as Record<string, unknown>);
    return Response.json({ access_token: "a-1", refresh_token: "r-1", expires_in: 3600 });
  });
  return exchanges;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Claude Pro/Max sign-in on code-sdk's login steps", () => {
  it("shows the link and exchanges the pasted code with the verifier that link was made with", async () => {
    const exchanges = fakeTokenEndpoint();
    const logins = new ModelSignIns<string>();
    const persist = vi.fn(async () => "saved");
    const started = await logins.begin({ ...member, provider: "anthropic", persist });
    expect(started).toMatchObject({ mode: "auth-url" });
    const state = new URL(started.verificationUri).searchParams.get("state");

    await logins.submit(started.loginId, member, `the-code#${state}`);
    expect(await logins.status(started.loginId, member, true)).toEqual({
      status: "connected",
      value: "saved",
      provider: "anthropic",
    });
    expect(exchanges[0]).toMatchObject({ code: "the-code", code_verifier: state });
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ credential: expect.objectContaining({ access: "a-1" }) }),
    );
  });
});
