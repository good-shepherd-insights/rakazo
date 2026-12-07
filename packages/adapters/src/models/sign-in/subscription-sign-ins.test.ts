import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelSignIns } from "./model-sign-ins.js";

type Answer = (request: Request) => Response | Promise<Response>;

/** Replaces the global fetch with fake provider endpoints, answering by `METHOD url`. */
function fakeEndpoints(routes: Record<string, Answer>) {
  const seen: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    const answer = routes[`${request.method} ${request.url.split("?")[0]}`];
    // Polls stay pending: these tests end once the card is shown.
    return answer ? answer(request) : new Response("pending", { status: 403 });
  });
  return seen;
}

/** The card a sign-in started with code-sdk's own login steps shows the person. */
async function card(provider: string) {
  const logins = new ModelSignIns<string>();
  return logins.begin({ userId: "u", spaceId: "w", provider, persist: async () => "" });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("device sign-ins on code-sdk's login steps", () => {
  it("shows the ChatGPT code from its device flow, never its local-port browser flow", async () => {
    fakeEndpoints({
      "POST https://auth.openai.com/api/accounts/deviceauth/usercode": () =>
        Response.json({ device_auth_id: "dev-1", user_code: "ABCD-1234", interval: 1 }),
    });
    expect(await card("openai-codex")).toMatchObject({
      mode: "device-code",
      userCode: "ABCD-1234",
      verificationUri: "https://auth.openai.com/codex/device",
    });
  });

  it("shows the Copilot code on github.com, never asking for an Enterprise host", async () => {
    const seen = fakeEndpoints({
      "POST https://github.com/login/device/code": () =>
        Response.json({
          device_code: "gd-1",
          user_code: "GH-1",
          verification_uri: "https://github.com/login/device",
          interval: 1,
          expires_in: 900,
        }),
    });
    expect(await card("github-copilot")).toMatchObject({ mode: "device-code", userCode: "GH-1" });
    expect(seen[0]?.url).toBe("https://github.com/login/device/code");
  });

  it("shows the xAI code code-sdk passes on", async () => {
    fakeEndpoints({
      "POST https://auth.x.ai/oauth2/device/code": () =>
        Response.json({
          device_code: "dc-1",
          user_code: "XAI-1",
          verification_uri: "https://accounts.x.ai/device",
          interval: 1,
          expires_in: 600,
        }),
    });
    expect(await card("xai")).toMatchObject({ mode: "device-code", userCode: "XAI-1" });
  });
});

const member = { userId: "u", spaceId: "w" };
const credential = { access: "a", refresh: "r", expires: Date.now() + 3_600_000 };

/** A device-code sign-in whose provider approves when the test says. */
function deviceSignIn(persist: () => Promise<string> = async () => "saved") {
  const answer = deferred<typeof credential>();
  const logins = new ModelSignIns<string>(() => ({
    start: async () => ({ url: "https://auth.example.test/device", userCode: "C-1", pending: {} }),
    poll: async () => ({ status: "complete" as const, credentials: await answer.promise }),
  }));
  const begin = () => logins.begin({ ...member, provider: "openai-codex", persist });
  return { logins, answer, begin };
}

describe("a subscription sign-in session", () => {
  it("saves the credential as the member who began it, and only that member reads it", async () => {
    const { logins, answer, begin } = deviceSignIn();
    const started = await begin();
    const stranger = { userId: "other", spaceId: "w" };
    answer.resolve(credential);
    expect(await logins.status(started.loginId, member)).toMatchObject({ status: "connected" });
    expect(await logins.status(started.loginId, stranger, true)).toMatchObject({ status: "error" });
    logins.cancel(started.loginId, stranger);
    expect(await logins.status(started.loginId, member, true)).toMatchObject({ value: "saved" });
  });

  it("shows fixed text for a provider refusal, never its words", async () => {
    const { logins, answer, begin } = deviceSignIn();
    const started = await begin();
    answer.reject(new Error("access_denied for person@example.test"));
    expect(await logins.status(started.loginId, member)).toEqual({
      status: "error",
      error: "Sign-in failed. Start again.",
      provider: "openai-codex",
    });
  });

  it("polls the provider no sooner than it asks to be polled again", async () => {
    const poll = vi.fn(async () => ({ status: "pending" as const, nextPollMs: 60_000 }));
    const logins = new ModelSignIns<string>(() => ({
      start: async () => ({
        url: "https://auth.example.test/device",
        userCode: "C-1",
        pending: {},
      }),
      poll,
    }));
    const started = await logins.begin({ ...member, provider: "xai", persist: async () => "" });
    expect(await logins.status(started.loginId, member)).toEqual({ status: "pending" });
    expect(await logins.status(started.loginId, member)).toEqual({ status: "pending" });
    expect(poll).toHaveBeenCalledOnce();
  });
});
