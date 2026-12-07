import type { AdapterContext, DecisionRequest } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { HttpDecisionProvider } from "./http-decisions.js";

const context: AdapterContext = {
  operationId: "review",
  traceId: "trace",
  userId: "user",
  spaceId: "space",
  runId: "run",
  signal: new AbortController().signal,
};
const request: DecisionRequest = {
  model: "typesafe/jev-1.14",
  state: { task: "fake task" },
  questions: {
    decision: {
      type: "choice",
      instructions: "Choose",
      criteria: { pass: "Safe", ask: "Needs a person" },
    },
  },
};
const response = (choice = "pass") =>
  new Response(
    JSON.stringify({
      id: "fake-request",
      model: request.model,
      answers: { decision: { type: "choice", choice, confidence: 0.9 } },
      usage: { input_tokens: 100, output_tokens: 10 },
    }),
  );

describe.each(["openrouter", "typesafe"] as const)("%s decision conformance", (provider) => {
  it("translates requests, validates choices, and reports token usage", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response());
    const onUsage = vi.fn();
    const result = await new HttpDecisionProvider(provider, {
      apiKey: "fake-key",
      fetch: fetchMock,
      onUsage,
    }).decide(request, context);
    expect(result.answers.decision).toEqual({ type: "choice", choice: "pass", confidence: 0.9 });
    expect(fetchMock).toHaveBeenCalledWith(
      provider === "openrouter"
        ? "https://openrouter.ai/api/alpha/decisions"
        : "https://api.typesafe.ai/v1/systemone",
      expect.objectContaining({
        redirect: "error",
        body: JSON.stringify(request),
        signal: context.signal,
      }),
    );
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        provider,
        model: request.model,
        callId: expect.any(String),
        inputTokens: 100,
        outputTokens: 10,
        providerRequestId: "fake-request",
      }),
    );
  });
  it("reports unknown token counts when the provider sends no usage", async () => {
    const onUsage = vi.fn();
    const body = await response().json();
    delete body.usage;
    const result = await new HttpDecisionProvider(provider, {
      apiKey: "fake-key",
      fetch: async () => Response.json(body),
      onUsage,
    }).decide(request, context);
    expect(result.usage).toMatchObject({ inputTokens: null, outputTokens: null });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining(result.usage));
  });
  it("rejects unknown answers while still reporting usage", async () => {
    const onUsage = vi.fn();
    await expect(
      new HttpDecisionProvider(provider, {
        apiKey: "fake-key",
        fetch: async () => response("unknown"),
        onUsage,
      }).decide(request, context),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 100 }));
  });
  it("reports an explicit provider rejection without exposing response bodies", async () => {
    const onUsage = vi.fn();
    await expect(
      new HttpDecisionProvider(provider, {
        apiKey: "fake-key",
        fetch: async () => new Response("fake-key", { status: 401 }),
        onUsage,
      }).decide(request, context),
    ).rejects.toMatchObject({ kind: "authentication" });
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 0, usageSource: "provider-rejected" }),
    );
    expect(JSON.stringify(onUsage.mock.calls)).not.toContain("fake-key");
  });
});

describe("decision provider failures", () => {
  it("reports an aborted request", async () => {
    const onUsage = vi.fn();
    const controller = new AbortController();
    await expect(
      new HttpDecisionProvider("openrouter", {
        apiKey: "fake-key",
        onUsage,
        fetch: async () => {
          controller.abort();
          throw new Error("aborted");
        },
      }).decide(request, { ...context, signal: controller.signal }),
    ).rejects.toBeDefined();
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ operationKind: "setup", usageSource: "aborted" }),
    );
  });

  it("reports unknown usage when a dispatched request loses its response", async () => {
    const onUsage = vi.fn();
    await expect(
      new HttpDecisionProvider("typesafe", {
        apiKey: "fake-key",
        onUsage,
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      }).decide(request, context),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: null, usageSource: "unavailable" }),
    );
  });

  it("asks OpenRouter for hosts that retain nothing, and leaves routing alone otherwise", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => response());
    for (const zeroDataRetention of [true, false])
      await new HttpDecisionProvider("openrouter", {
        apiKey: "fake-key",
        fetch: fetchMock,
        zeroDataRetention,
      }).decide(request, context);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0]).toEqual({ ...request, provider: { zdr: true } });
    expect(bodies[1]).toEqual(request);
  });

  it("refuses data retention limits on a host that cannot enforce them", () => {
    expect(
      () => new HttpDecisionProvider("typesafe", { apiKey: "fake-key", zeroDataRetention: true }),
    ).toThrow(expect.objectContaining({ kind: "invalid" }));
  });

  it("refuses a blank API key before any request", () => {
    expect(() => new HttpDecisionProvider("typesafe", { apiKey: " " })).toThrow(
      expect.objectContaining({ kind: "authentication" }),
    );
  });

  it.each([
    [422, "invalid", { inputTokens: 0, usageSource: "provider-rejected" }],
    [429, "busy", { inputTokens: 0, usageSource: "provider-rejected" }],
    [503, "unavailable", { inputTokens: null, usageSource: "unavailable" }],
  ] as const)("maps HTTP %i to %s", async (status, kind, usage) => {
    const onUsage = vi.fn();
    await expect(
      new HttpDecisionProvider("typesafe", {
        apiKey: "fake-key",
        onUsage,
        fetch: async () => new Response("", { status }),
      }).decide(request, context),
    ).rejects.toMatchObject({ kind });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining(usage));
  });
});

it("retains header request IDs when a response is malformed", async () => {
  const onUsage = vi.fn();
  await expect(
    new HttpDecisionProvider("openrouter", {
      apiKey: "fake-key",
      onUsage,
      fetch: async () =>
        new Response("invalid-json", { headers: { "x-request-id": "request-fixture" } }),
    }).decide(request, context),
  ).rejects.toMatchObject({ kind: "unavailable" });
  expect(onUsage).toHaveBeenCalledWith(
    expect.objectContaining({ providerRequestId: "request-fixture" }),
  );
});

it.each(["fake-request", "", "   ", undefined])(
  "keeps a usable request ID when the body supplies %j",
  async (bodyId) => {
    const result = await new HttpDecisionProvider("openrouter", {
      apiKey: "fake-key",
      fetch: async () =>
        Response.json(
          { ...(await response().json()), id: bodyId },
          { headers: { "x-request-id": "transport-fixture" } },
        ),
    }).decide(request, context);
    expect(result.usage?.providerRequestId).toBe(bodyId?.trim() || "transport-fixture");
  },
);

it("sends nothing and reports nothing when cancelled before dispatch", async () => {
  const controller = new AbortController();
  controller.abort();
  const onUsage = vi.fn();
  const fetchMock = vi.fn();
  await expect(
    new HttpDecisionProvider("typesafe", { apiKey: "fake-key", fetch: fetchMock, onUsage }).decide(
      request,
      { ...context, signal: controller.signal },
    ),
  ).rejects.toBeDefined();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onUsage).not.toHaveBeenCalled();
});
