import { VoiceAccountError } from "@rakazo/adapter-kit";
import * as adapters from "@rakazo/adapters";
import { VoiceProviderRefusedError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import * as db from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isVoiceProviderFailure } from "../voice/http-errors.js";
import type { VoiceDeps } from "./voice.js";
import {
  disconnectVoiceCredential,
  MAX_SPEAK_REQUEST_BYTES,
  MAX_TRANSCRIBE_REQUEST_BYTES,
  mountVoiceHttpRoutes,
  persistVoiceCredential,
  prepareVoice,
  resolveVoiceTarget,
  speechModelValue,
  synthesizeVoice,
  toVoiceCredential,
  toVoiceStatus,
  transcribeInboundVoice,
  transcribeVoice,
  voiceCredentialPlaintext,
} from "./voice.js";

describe("toVoiceStatus", () => {
  it("treats a saved key without a voice as configured but not ready", () => {
    expect(toVoiceStatus({ provider: "elevenlabs", voiceId: "" })).toEqual({
      configured: true,
      ready: false,
      transcribe: true,
      provider: "elevenlabs",
      voiceId: "",
    });
  });

  it("is ready once a voice is chosen", () => {
    expect(toVoiceStatus({ provider: "cartesia", voiceId: "katie" }).ready).toBe(true);
    expect(toVoiceStatus({ provider: "cartesia", voiceId: "katie" }).transcribe).toBe(false);
  });

  it("is off when nothing is connected", () => {
    expect(toVoiceStatus(null)).toEqual({
      configured: false,
      ready: false,
      transcribe: false,
      provider: null,
      voiceId: "",
    });
  });
});

const voiceOriginEnv = {
  webOrigin: "https://app.example.test",
  apiUrl: "https://api.example.test",
  authUrl: "https://app.example.test",
};

describe("voice HTTP routes", () => {
  it("rejects unauthenticated speak and transcribe", async () => {
    const app = new Hono();
    mountVoiceHttpRoutes(app, {} as VoiceDeps, async () => null, voiceOriginEnv);
    const speak = await app.request("/api/voice/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const transcribe = await app.request("/api/voice/transcribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ audioBase64: "AAAA", mimeType: "audio/webm" }),
    });
    expect(speak.status).toBe(401);
    expect(transcribe.status).toBe(401);
  });

  it.each(["/api/voice/speak", "/api/voice/transcribe"])(
    "rejects cookie requests to %s from an untrusted origin before authenticating",
    async (path) => {
      const authenticate = vi.fn(async () => actor);
      const app = new Hono();
      mountVoiceHttpRoutes(app, {} as VoiceDeps, authenticate, voiceOriginEnv);

      const rejected = await app.request(path, {
        method: "POST",
        headers: {
          cookie: "session=1",
          origin: "https://other.example.test",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ text: "hello" }),
      });

      expect(rejected.status).toBe(403);
      await expect(rejected.json()).resolves.toEqual({ error: "Request origin is not allowed." });
      expect(authenticate).not.toHaveBeenCalled();

      const trusted = await app.request(path, {
        method: "POST",
        headers: {
          cookie: "session=1",
          origin: voiceOriginEnv.webOrigin,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      const bearer = await app.request(path, {
        method: "POST",
        headers: {
          cookie: "session=1",
          origin: "https://other.example.test",
          authorization: "Bearer token",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });

      expect(trusted.status).not.toBe(403);
      expect(bearer.status).not.toBe(403);
      expect(authenticate).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["/api/voice/speak", MAX_SPEAK_REQUEST_BYTES],
    ["/api/voice/transcribe", MAX_TRANSCRIBE_REQUEST_BYTES],
  ])(
    "rejects a declared oversized body on %s without waiting for cancellation",
    async (path, max) => {
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const request = new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(max + 1),
        },
        body: new ReadableStream({ cancel }),
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      const app = new Hono();
      mountVoiceHttpRoutes(
        app,
        {} as VoiceDeps,
        async () => ({ userId: "user", spaceId: "space" }) as Actor,
        voiceOriginEnv,
      );

      const response = await app.request(request);

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual({ error: "Request body is too large." });
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("stops reading a streamed oversized speak body", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const request = new Request("http://localhost/api/voice/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_SPEAK_REQUEST_BYTES + 1));
        },
        cancel,
      }),
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const app = new Hono();
    mountVoiceHttpRoutes(
      app,
      {} as VoiceDeps,
      async () => ({ userId: "user", spaceId: "space" }) as Actor,
      voiceOriginEnv,
    );

    const response = await app.request(request);

    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

const actor = { userId: "user-1", spaceId: "space-1" } as Actor;

function makeDisconnectDeps(
  overrides: {
    existing?: Array<{ id: string; secretId: string; userId: string; provider: string }>;
    modelReferences?: number;
    voiceReferences?: number;
  } = {},
) {
  const rows = overrides.existing ?? [];
  const findMany = vi.fn().mockResolvedValue(rows);
  const preferenceDeleteMany = vi.fn().mockResolvedValue({ count: rows.length });
  const accountPreferenceDeleteMany = vi.fn().mockResolvedValue({ count: rows.length });
  const credentialDeleteMany = vi.fn().mockResolvedValue({ count: rows.length });
  const modelCount = vi.fn().mockResolvedValue(overrides.modelReferences ?? 0);
  const voiceCount = vi.fn().mockResolvedValue(overrides.voiceReferences ?? 0);
  const secretDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    userVoiceCredential: {
      findMany,
      deleteMany: credentialDeleteMany,
      count: voiceCount,
    },
    spaceVoicePreference: { deleteMany: preferenceDeleteMany },
    userVoicePreference: { deleteMany: accountPreferenceDeleteMany },
    userModelCredential: { count: modelCount },
    secret: { deleteMany: secretDeleteMany },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (callback: (tx: typeof prisma) => unknown) =>
    callback(prisma),
  );
  const deps = {
    prisma: prisma as unknown as PrismaClient,
    secrets: { put: vi.fn(), load: vi.fn() },
    env: { agentRuntime: "mastra" },
  } as unknown as VoiceDeps;
  return {
    deps,
    findMany,
    preferenceDeleteMany,
    accountPreferenceDeleteMany,
    credentialDeleteMany,
    secretDeleteMany,
    transaction: prisma.$transaction,
  };
}

describe("disconnectVoiceCredential", () => {
  it("removes the actor credential, clears its default, and deletes an unreferenced secret", async () => {
    const existing = {
      id: "cred-1",
      secretId: "secret-1",
      userId: actor.userId,
      provider: "scripted",
    };
    const {
      deps,
      findMany,
      preferenceDeleteMany,
      accountPreferenceDeleteMany,
      credentialDeleteMany,
      secretDeleteMany,
    } = makeDisconnectDeps({ existing: [existing] });

    await expect(disconnectVoiceCredential(deps, actor, { provider: "scripted" })).resolves.toEqual(
      {
        ok: true,
      },
    );

    expect(findMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, provider: "scripted" },
    });
    // From the account's voice and every Space's own.
    expect(accountPreferenceDeleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, credentialId: { in: ["cred-1"] } },
    });
    expect(preferenceDeleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, credentialId: { in: ["cred-1"] } },
    });
    expect(credentialDeleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, id: { in: ["cred-1"] } },
    });
    expect(secretDeleteMany).toHaveBeenCalledWith({ where: { id: "secret-1" } });
  });

  it("removes every actor credential for that provider", async () => {
    const { deps, preferenceDeleteMany, credentialDeleteMany, secretDeleteMany } =
      makeDisconnectDeps({
        existing: [
          {
            id: "cred-new",
            secretId: "secret-new",
            userId: actor.userId,
            provider: "scripted",
          },
          {
            id: "cred-old",
            secretId: "secret-old",
            userId: actor.userId,
            provider: "scripted",
          },
        ],
      });

    await expect(disconnectVoiceCredential(deps, actor, { provider: "scripted" })).resolves.toEqual(
      {
        ok: true,
      },
    );

    expect(preferenceDeleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, credentialId: { in: ["cred-new", "cred-old"] } },
    });
    expect(credentialDeleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, id: { in: ["cred-new", "cred-old"] } },
    });
    expect(secretDeleteMany).toHaveBeenCalledWith({ where: { id: "secret-new" } });
    expect(secretDeleteMany).toHaveBeenCalledWith({ where: { id: "secret-old" } });
  });

  it("keeps a secret while another credential still references it", async () => {
    const { deps, credentialDeleteMany, secretDeleteMany } = makeDisconnectDeps({
      existing: [
        {
          id: "cred-1",
          secretId: "secret-shared",
          userId: actor.userId,
          provider: "scripted",
        },
      ],
      voiceReferences: 1,
    });

    await expect(disconnectVoiceCredential(deps, actor, { provider: "scripted" })).resolves.toEqual(
      {
        ok: true,
      },
    );

    expect(credentialDeleteMany).toHaveBeenCalled();
    expect(secretDeleteMany).not.toHaveBeenCalled();
  });

  it("does not delete another actor's credential", async () => {
    const { deps, findMany, preferenceDeleteMany, credentialDeleteMany, secretDeleteMany } =
      makeDisconnectDeps();

    await expect(
      disconnectVoiceCredential(deps, { ...actor, userId: "intruder" }, { provider: "scripted" }),
    ).resolves.toEqual({ ok: true });

    expect(findMany).toHaveBeenCalledWith({
      where: { userId: "intruder", provider: "scripted" },
    });
    expect(preferenceDeleteMany).not.toHaveBeenCalled();
    expect(credentialDeleteMany).not.toHaveBeenCalled();
    expect(secretDeleteMany).not.toHaveBeenCalled();
  });

  it("rejects a blank provider before opening a transaction", async () => {
    const { deps, transaction } = makeDisconnectDeps();

    await expect(disconnectVoiceCredential(deps, actor, { provider: "   " })).rejects.toMatchObject(
      {
        code: "BAD_REQUEST",
      },
    );
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("isVoiceProviderFailure", () => {
  it("treats provider refusals and timeouts as expected but keeps bugs reported", () => {
    expect(isVoiceProviderFailure(new Error("Fish Audio could not speak that (500)."))).toBe(true);
    expect(isVoiceProviderFailure(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isVoiceProviderFailure(new VoiceProviderRefusedError("speaking failed", 400))).toBe(
      true,
    );
    expect(isVoiceProviderFailure(new TypeError("Cannot read properties of undefined"))).toBe(
      false,
    );
    expect(isVoiceProviderFailure("boom")).toBe(false);
  });
});

describe("speechModelValue", () => {
  it("trims a model id and treats blank as no override", () => {
    expect(speechModelValue("  s1  ")).toBe("s1");
    expect(speechModelValue(" eleven_v4 ")).toBe("eleven_v4");
    expect(speechModelValue(" ")).toBeNull();
  });

  it("rejects a model id that cannot be a header or a JSON model id", () => {
    expect(() => speechModelValue("s1\ninjected")).toThrow("That speech model id is not valid.");
  });
});

describe("prepareVoice", () => {
  const long = "The deploy finished and every check passed. ".repeat(20);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function depsWith(summarize?: ReturnType<typeof vi.fn>) {
    const prisma = {
      bot: { findFirst: vi.fn().mockResolvedValue({ voiceId: "voice-1" }) },
      aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue({
          isDefault: true,
          voiceId: "voice-1",
          speechModel: "",
          credential: {
            id: "cred-1",
            userId: actor.userId,
            provider: "elevenlabs",
            secretId: "secret-1",
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        }),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "c" }) },
    };
    return {
      prisma,
      secrets: { load: vi.fn().mockReturnValue("key"), put: vi.fn() },
      speechSummary: summarize ? { summarize, minChars: 600 } : undefined,
      env: { agentRuntime: "mastra" },
    } as unknown as VoiceDeps;
  }

  it("reads a long bot reply as the bot model's summary", async () => {
    const summarize = vi.fn().mockResolvedValue("Deploy done. Next, the release notes.");
    const result = await prepareVoice(depsWith(summarize), actor, { text: long, botId: "bot-1" });
    expect(summarize).toHaveBeenCalledWith(actor, "bot-1", long, undefined);
    expect(result).toEqual({
      ready: true,
      utterances: ["Deploy done.", "Next, the release notes."],
    });
  });

  it.each([
    ["Chinese", "中".repeat(2400)],
    ["Japanese", "あ".repeat(2400)],
  ])("synthesizes long %s replies in full without a summary", async (_name, text) => {
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array([1]), mimeType: "audio/mpeg" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);

    for (const summarize of [undefined, vi.fn().mockResolvedValue(null)]) {
      const deps = depsWith(summarize);
      const result = await prepareVoice(deps, actor, { text, botId: "bot-1" });
      expect(result.ready).toBe(true);
      const app = new Hono();
      mountVoiceHttpRoutes(app, deps, async () => actor, voiceOriginEnv);
      synthesize.mockClear();

      for (const utterance of result.utterances) {
        const response = await app.request("/api/voice/speak", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: utterance, botId: "bot-1" }),
        });
        expect(response.status).toBe(200);
      }

      expect(result.utterances.length).toBeGreaterThan(1);
      expect(result.utterances.join("")).toBe(text);
      expect(synthesize.mock.calls.map(([request]) => request.text)).toEqual(result.utterances);
    }
  });

  it("reads short replies, and replies when summarizing fails or is not enabled, in full", async () => {
    const failing = vi.fn().mockResolvedValue(null);
    const short = await prepareVoice(depsWith(failing), actor, { text: "Done.", botId: "bot-1" });
    expect(short.utterances).toEqual(["Done."]);
    expect(failing).not.toHaveBeenCalled();

    const failed = await prepareVoice(depsWith(failing), actor, { text: long, botId: "bot-1" });
    expect(failed.utterances.join(" ")).toContain("every check passed");

    const unspeakable = vi.fn().mockResolvedValue("🎉");
    const empty = await prepareVoice(depsWith(unspeakable), actor, { text: long, botId: "bot-1" });
    expect(empty.utterances.join(" ")).toContain("every check passed");

    const off = await prepareVoice(depsWith(), actor, { text: long, botId: "bot-1" });
    expect(off.utterances.join(" ")).toContain("every check passed");
  });
});

describe("synthesizeVoice", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the speech model stored on that connection", async () => {
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/mpeg" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const prisma = {
      aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue({
          isDefault: true,
          voiceId: "voice-1",
          speechModel: "s1",
          credential: {
            id: "cred-1",
            userId: actor.userId,
            provider: "fish-audio",
            secretId: "secret-1",
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
    };
    const deps = {
      prisma,
      secrets: { load: vi.fn().mockReturnValue("fish-key"), put: vi.fn() },
      env: { agentRuntime: "mastra" },
    } as unknown as VoiceDeps;

    await synthesizeVoice(deps, actor, { text: "Hello" });

    expect(synthesize).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Hello",
        voiceId: "voice-1",
        apiKey: "fish-key",
        model: "s1",
      }),
      expect.anything(),
    );
  });

  it("omits the model when the connection has no override", async () => {
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/mpeg" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const prisma = {
      aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue({
          isDefault: true,
          voiceId: "voice-1",
          speechModel: null,
          credential: {
            id: "cred-1",
            userId: actor.userId,
            provider: "fish-audio",
            secretId: "secret-1",
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
    };
    const deps = {
      prisma,
      secrets: { load: vi.fn().mockReturnValue("fish-key"), put: vi.fn() },
      env: { agentRuntime: "mastra" },
    } as unknown as VoiceDeps;

    await synthesizeVoice(deps, actor, { text: "Hello" });

    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({ model: undefined });
  });

  it("speaks with the account voice when asked for it in a Space that overrides voice", async () => {
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/mpeg" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const preference = (voiceId: string) => ({
      isDefault: true,
      voiceId,
      speechModel: null,
      credential: {
        id: "cred-1",
        userId: actor.userId,
        provider: "fish-audio",
        secretId: "secret-1",
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    });
    const prisma = {
      aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue({ setting: "voice" }) },
      userVoicePreference: { findFirst: vi.fn().mockResolvedValue(preference("account-voice")) },
      spaceVoicePreference: { findFirst: vi.fn().mockResolvedValue(preference("space-voice")) },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
    };
    const deps = {
      prisma,
      secrets: { load: vi.fn().mockReturnValue("fish-key"), put: vi.fn() },
      env: { agentRuntime: "mastra" },
    } as unknown as VoiceDeps;

    await synthesizeVoice(deps, actor, { text: "Hello", scope: "account" });
    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({ voiceId: "account-voice" });
    await synthesizeVoice(deps, actor, { text: "Hello" });
    expect(synthesize.mock.calls[1]?.[0]).toMatchObject({ voiceId: "space-voice" });
  });

  it.each([
    ["VOICE_OUT_OF_CREDIT", 402],
    ["VOICE_KEY_REJECTED", 403],
    [undefined, 403],
  ] as const)("answers %s from the provider with HTTP %i and a warning", async (code, status) => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    const synthesize = vi
      .fn()
      .mockRejectedValue(
        new VoiceAccountError(code, "Fish Audio says this account is out of credit."),
      );
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const prisma = {
      aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue({
          isDefault: true,
          voiceId: "voice-1",
          speechModel: null,
          credential: {
            id: "cred-1",
            userId: actor.userId,
            provider: "fish-audio",
            secretId: "secret-1",
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
    };
    const deps = {
      prisma,
      secrets: { load: vi.fn().mockReturnValue("fish-key"), put: vi.fn() },
      env: { agentRuntime: "mastra" },
    } as unknown as VoiceDeps;
    const app = new Hono();
    mountVoiceHttpRoutes(app, deps, async () => actor, voiceOriginEnv);

    const response = await app.request("/api/voice/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello" }),
    });

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({
      error: "Fish Audio says this account is out of credit.",
      code,
    });
    expect(sink.events.map((event) => event.level)).toEqual(["warn"]);
    installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
  });
});

describe("voiceCredentialPlaintext", () => {
  it("keeps a hosted provider's key as the secret and requires one", () => {
    expect(voiceCredentialPlaintext({ provider: "openai", plaintext: "sk-test-key" })).toBe(
      "sk-test-key",
    );
    expect(() => voiceCredentialPlaintext({ provider: "openai", plaintext: "  " })).toThrow(
      "Enter an API key.",
    );
  });

  it("links a blank key to the model connection only where the provider allows it", () => {
    expect(voiceCredentialPlaintext({ provider: "xai", plaintext: "  " })).toBe(
      adapters.modelConnectionVoiceSecret(),
    );
    expect(
      voiceCredentialPlaintext({ provider: "xai", plaintext: "", modelCredentialId: "model-1" }),
    ).toBe(adapters.modelConnectionVoiceSecret("model-1"));
    expect(voiceCredentialPlaintext({ provider: "xai", plaintext: "xai-test-key" })).toBe(
      "xai-test-key",
    );
    expect(() => voiceCredentialPlaintext({ provider: "xai", plaintext: "short" })).toThrow(
      "Enter an API key.",
    );
    expect(() => voiceCredentialPlaintext({ provider: "openai", plaintext: "" })).toThrow(
      "Enter an API key.",
    );
  });

  it("ignores any pasted key for a keyless provider", () => {
    expect(voiceCredentialPlaintext({ provider: "macos", plaintext: "" })).toBe("macos");
    expect(voiceCredentialPlaintext({ provider: "macos", plaintext: "sk-test-key" })).toBe("macos");
  });
});

describe("voice transcription", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const owner = { userId: "user-1", spaceId: "space-1" };

  function deps(
    provider: string,
    overrides: { preference?: unknown | null; load?: () => string; consent?: boolean } = {},
  ) {
    return {
      prisma: {
        aiDataConsent: {
          findFirst: vi
            .fn()
            .mockImplementation(async ({ where }) =>
              overrides.consent ? { recipientKey: where.recipientKey } : null,
            ),
        },
        spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
        userVoicePreference: {
          findFirst: vi.fn().mockResolvedValue(
            overrides.preference === undefined
              ? {
                  isDefault: true,
                  voiceId: "voice-1",
                  speechModel: null,
                  credential: {
                    id: "cred-1",
                    userId: owner.userId,
                    provider,
                    secretId: "secret-1",
                    createdAt: new Date(0),
                    updatedAt: new Date(0),
                  },
                }
              : overrides.preference,
          ),
        },
        secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "c" }) },
      },
      secrets: {
        load: vi.fn().mockImplementation(async () => overrides.load?.() ?? "key"),
        put: vi.fn(),
      },
      env: { agentRuntime: "mastra" },
    } as unknown as VoiceDeps;
  }

  it("checks synthesis consent before each clip", async () => {
    const provider = "openai";
    const settings = { consent: true, load: () => "sk-test-key" };
    const speech = deps(provider, settings);
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/wav" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);

    await synthesizeVoice(speech, actor, { text: "First sentence." });
    settings.consent = false;
    await expect(
      synthesizeVoice(speech, actor, { text: "Second sentence." }),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: "AI_CONSENT_REQUIRED",
    });

    const recipient = adapters.aiRecipient({ provider, use: "voice" });
    expect(speech.prisma.aiDataConsent.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ recipientKey: recipient?.key }) }),
    );
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it("refuses to send a recording after consent for the voice provider is withdrawn", async () => {
    const provider = "openai";
    const speech = deps(provider, { load: () => "sk-test-key" });
    const createProvider = vi.spyOn(adapters, "createVoiceProvider");

    await expect(
      transcribeVoice(speech, actor, { audio: new Uint8Array([1, 2]), mimeType: "audio/ogg" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: "AI_CONSENT_REQUIRED" });
    expect(speech.prisma.aiDataConsent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: actor.userId,
          spaceId: actor.spaceId,
          recipientKey: adapters.aiRecipient({ provider, use: "voice" })?.key,
        }),
      }),
    );
    expect(createProvider).not.toHaveBeenCalled();
  });

  it("returns the transcript from the owner's default voice provider", async () => {
    const transcribe = vi.fn().mockResolvedValue({ text: "spoken words " });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ transcribe } as never);

    await expect(
      transcribeInboundVoice(deps("openai", { consent: true }), owner, {
        audio: new Uint8Array([1, 2]),
        mimeType: "audio/ogg",
      }),
    ).resolves.toBe("spoken words ");
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        audio: expect.any(Uint8Array),
        mimeType: "audio/ogg",
        apiKey: "key",
      }),
      expect.objectContaining({ spaceId: "space-1", userId: "user-1" }),
    );
  });

  it("passes the caller's cancel signal to the provider", async () => {
    const transcribe = vi.fn().mockResolvedValue({ text: "spoken words" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ transcribe } as never);
    const controller = new AbortController();

    await transcribeInboundVoice(deps("openai", { consent: true }), owner, {
      audio: new Uint8Array([1, 2]),
      mimeType: "audio/ogg",
      signal: controller.signal,
    });
    expect(transcribe).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it("keeps inbound audio as an attachment without transcription consent", async () => {
    const transcribe = vi.fn();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ transcribe } as never);

    await expect(
      transcribeInboundVoice(deps("openai"), owner, {
        audio: new Uint8Array([1]),
        mimeType: "audio/ogg",
      }),
    ).resolves.toBeNull();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("returns null when the owner has no default voice credential", async () => {
    const create = vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({} as never);

    await expect(
      transcribeInboundVoice(deps("openai", { preference: null }), owner, {
        audio: new Uint8Array([1]),
        mimeType: "audio/ogg",
      }),
    ).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it("returns null when the provider does not transcribe", async () => {
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize: vi.fn() } as never);

    await expect(
      transcribeInboundVoice(deps("cartesia"), owner, {
        audio: new Uint8Array([1]),
        mimeType: "audio/ogg",
      }),
    ).resolves.toBeNull();
  });

  it("skips oversize audio without calling the provider", async () => {
    const transcribe = vi.fn();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ transcribe } as never);

    await expect(
      transcribeInboundVoice(deps("openai"), owner, {
        audio: new Uint8Array(adapters.MAX_TRANSCRIBE_BYTES + 1),
        mimeType: "audio/ogg",
      }),
    ).resolves.toBeNull();
    expect(transcribe).not.toHaveBeenCalled();
  });
});

describe("resolveVoiceTarget", () => {
  it("refuses a botId containing a NUL byte without querying Postgres", async () => {
    const findFirst = vi.fn();
    await expect(
      resolveVoiceTarget({ prisma: { bot: { findFirst } } } as unknown as VoiceDeps, actor, {
        botId: "bot\u00001",
      }),
    ).rejects.toBeInstanceOf(db.IsolationError);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
