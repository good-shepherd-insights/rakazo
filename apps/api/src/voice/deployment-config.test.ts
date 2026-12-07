import * as adapters from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceDeps } from "../calls/voice.js";
import {
  effectiveVoiceStatus,
  loadDefaultVoiceCredential,
  loadVoiceCredential,
  synthesizeVoice,
  transcribeInboundVoice,
  transcribeVoice,
} from "../calls/voice.js";
import { deploymentVoiceFromEnv } from "./deployment-config.js";

const models = { ttsModel: "speech-model", sttModel: "speech-model" };
const config = {
  provider: "scripted",
  connection: { plaintext: "fake-server-key", ...models },
  voiceId: "test-voice",
};
const actor = { userId: "test-user", spaceId: "test-space" } as Actor;
function deps(override = false, cred: unknown = null) {
  return {
    env: { deploymentVoice: deploymentVoiceFromEnv(JSON.stringify(config)) },
    prisma: {
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(override ? {} : null) },
      userVoicePreference: { findFirst: vi.fn().mockResolvedValue(cred) },
      spaceVoicePreference: { findFirst: vi.fn().mockResolvedValue(null) },
      userVoiceCredential: { findFirst: vi.fn().mockResolvedValue(null) },
      secret: { findFirst: vi.fn().mockResolvedValue(null) },
    },
    secrets: { load: vi.fn() },
  } as unknown as VoiceDeps;
}

describe("deployment speech default", () => {
  it("is optional and rejects invalid input without disclosing it", () => {
    expect(deploymentVoiceFromEnv(undefined)).toBeUndefined();
    expect(() => deploymentVoiceFromEnv("secret-invalid-json")).toThrow(
      /^Invalid DEPLOYMENT_VOICE connection$/,
    );
  });
  it("rejects a missing dedicated key and a model the provider does not offer", () => {
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({ ...config, connection: { plaintext: " ", ...models } }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
    expect(() => deploymentVoiceFromEnv(JSON.stringify({ ...config, provider: "xai" }))).toThrow(
      "Invalid DEPLOYMENT_VOICE",
    );
  });
  it.each(["baseUrl", "sttBaseUrl", "sttApiKey"])(
    "rejects unsupported %s fields instead of disclosing an unused endpoint",
    (field) => {
      expect(() =>
        deploymentVoiceFromEnv(
          JSON.stringify({
            ...config,
            provider: "openai",
            connection: {
              plaintext: "fake-server-key",
              ...models,
              [field]: field === "sttApiKey" ? "fake-stt-key" : "https://unused.example.test",
            },
          }),
        ),
      ).toThrow("Invalid DEPLOYMENT_VOICE");
    },
  );
  it.each(["baseUrl", "sttBaseUrl"])(
    "rejects dispatch-incompatible %s at startup without exposing credentials",
    (field) => {
      for (const value of [
        "https://fake-user:fake-password@speech.example.test/v1",
        "http://speech.example.test/v1",
        "http://169.254.169.254/v1",
      ]) {
        expect(() =>
          deploymentVoiceFromEnv(
            JSON.stringify({
              ...config,
              provider: "openai-compatible",
              connection: {
                plaintext: "fake-server-key",
                ...models,
                baseUrl: "https://speech.example.test/v1",
                [field]: value,
                ...(field === "sttBaseUrl" ? { sttApiKey: "fake-stt-key" } : {}),
              },
            }),
            true,
          ),
        ).toThrow(/^Invalid DEPLOYMENT_VOICE connection$/);
      }
    },
  );
  it("uses the deployment's private-endpoint policy and validates its models", () => {
    const privateConfig = {
      ...config,
      provider: "openai-compatible",
      connection: { plaintext: "fake-server-key", ...models, baseUrl: "http://127.0.0.1:8880/v1" },
    };
    expect(() => deploymentVoiceFromEnv(JSON.stringify(privateConfig))).toThrow(
      "Invalid DEPLOYMENT_VOICE",
    );
    expect(deploymentVoiceFromEnv(JSON.stringify(privateConfig), true)).toBeDefined();
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({
          ...privateConfig,
          connection: { ...privateConfig.connection, ttsModel: "model with spaces" },
        }),
        true,
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it.each(["baseUrl", "sttBaseUrl"])("rejects an invalid %s before consent", (field) => {
    for (const value of ["not a url", "ftp://speech.example.test"]) {
      expect(() =>
        deploymentVoiceFromEnv(
          JSON.stringify({
            ...config,
            provider: "openai-compatible",
            connection: {
              plaintext: "fake-server-key",
              ...models,
              baseUrl: "https://speech.example.test/v1",
              [field]: value,
            },
          }),
        ),
      ).toThrow("Invalid DEPLOYMENT_VOICE");
    }
  });
  it.each([
    { plaintext: "fake-server-key", ...models },
    {
      plaintext: "fake-server-key",
      ...models,
      baseUrl: "https://speech.example.test/v1",
      sttApiKey: "fake-unused-key",
    },
  ])("rejects incomplete compatible connections before advertising speech", (connection) => {
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({ ...config, provider: "openai-compatible", connection }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it("validates a provider's fixed transcription model independently", () => {
    const valid = {
      ...config,
      provider: "xai",
      connection: {
        plaintext: "fake-server-key",
        ttsModel: "tts",
        sttModel: "grok-voice-transcribe-2.0",
      },
    };
    expect(deploymentVoiceFromEnv(JSON.stringify(valid))).toBeDefined();
    expect(() =>
      deploymentVoiceFromEnv(
        JSON.stringify({
          ...valid,
          connection: { ...valid.connection, sttModel: "mistyped-model" },
        }),
      ),
    ).toThrow("Invalid DEPLOYMENT_VOICE");
  });
  it("passes its models to a compatible service", async () => {
    const configured = deploymentVoiceFromEnv(
      JSON.stringify({
        ...config,
        provider: "openai-compatible",
        connection: {
          plaintext: "fake-server-key",
          baseUrl: "https://speech.example.test/v1",
          ttsModel: "chosen-speech",
          sttModel: "chosen-transcription",
        },
      }),
    )!;
    const d = deps();
    d.env!.deploymentVoice = configured;
    const loaded = await loadDefaultVoiceCredential(d, actor);
    expect(JSON.parse(loaded!.apiKey)).toMatchObject({
      ttsModel: "chosen-speech",
      sttModel: "chosen-transcription",
    });
  });
  it("makes speech ready without storing user credentials", async () => {
    const d = deps();
    expect(await effectiveVoiceStatus(d, actor)).toMatchObject({ ready: true, configured: true });
    expect(await loadDefaultVoiceCredential(d, actor)).toMatchObject({
      deployment: true,
      cred: { provider: "scripted", voiceId: "test-voice" },
      apiKey: "fake-server-key",
    });
    expect(d.secrets.load).not.toHaveBeenCalled();
  });
  it("respects an empty Space override and explicit connection requests", async () => {
    expect(await loadDefaultVoiceCredential(deps(true), actor)).toBeNull();
    expect(await loadVoiceCredential(deps(), actor, "scripted")).toBeNull();
    expect(await effectiveVoiceStatus(deps(true), actor)).toMatchObject({ ready: false });
  });
  it("does not replace a broken explicit connection or decrypt it for status", async () => {
    const d = deps(false, {
      credential: { id: "saved", provider: "scripted", secretId: "missing" },
      voiceId: "explicit",
      isDefault: true,
    });
    expect(await effectiveVoiceStatus(d, actor)).toMatchObject({ voiceId: "explicit" });
    expect(await loadDefaultVoiceCredential(d, actor)).toBeNull();
    expect(d.secrets.load).not.toHaveBeenCalled();
  });
});

describe("automatic included voice-note consent", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(["missing", "synthesis-only", "previous-endpoint", "allowed"])(
    "checks the actual recognition recipient before dispatch (%s)",
    async (consent) => {
      const d = deps();
      const connection = {
        plaintext: "fake-server-key",
        ...models,
        baseUrl: "https://speech.example.test/v1",
        sttBaseUrl: "https://recognition.example.test/v1",
      };
      d.env!.deploymentVoice = deploymentVoiceFromEnv(
        JSON.stringify({ ...config, provider: "openai-compatible", connection }),
      )!;
      const recipient = adapters.aiRecipient({
        provider: "openai-compatible",
        use: "voice",
        baseUrl:
          consent === "synthesis-only"
            ? connection.baseUrl
            : consent === "previous-endpoint"
              ? "https://old-recognition.example.test/v1"
              : connection.sttBaseUrl,
      })!;
      const findMany = vi.fn(async () =>
        consent === "missing" ? [] : [{ recipientKey: recipient.key }],
      );
      Object.assign(d.prisma, { aiDataConsent: { findMany } });
      const transcribe = vi.fn(async () => ({ text: "Synthetic transcript" }));
      const create = vi
        .spyOn(adapters, "createVoiceProvider")
        .mockReturnValue({ transcribe } as never);
      const result = await transcribeInboundVoice(d, actor, {
        audio: new Uint8Array([1]),
        mimeType: "audio/ogg",
      });
      expect(result).toBe(consent === "allowed" ? "Synthetic transcript" : null);
      expect(findMany).toHaveBeenCalledWith({
        where: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          version: AI_DISCLOSURE_VERSION,
          recipientKey: {
            in: [
              adapters.aiRecipient({
                provider: "openai-compatible",
                use: "voice",
                baseUrl: connection.sttBaseUrl,
              })!.key,
            ],
          },
        },
        select: { recipientKey: true },
      });
      if (consent === "allowed") {
        expect(transcribe).toHaveBeenCalledOnce();
      } else {
        expect(create).not.toHaveBeenCalled();
        expect(transcribe).not.toHaveBeenCalled();
      }
    },
  );
});

describe("interactive included speech consent", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(["synthesize", "transcribe"] as const)(
    "requires consent for the actual %s recipient before admission or dispatch",
    async (operation) => {
      for (const consent of ["missing", "other-operation", "allowed"]) {
        const d = deps();
        const connection = {
          plaintext: "fake-server-key",
          ...models,
          baseUrl: "https://speech.example.test/v1",
          sttBaseUrl: "https://recognition.example.test/v1",
        };
        d.env!.deploymentVoice = deploymentVoiceFromEnv(
          JSON.stringify({ ...config, provider: "openai-compatible", connection }),
        );
        const requestedUrl =
          operation === "synthesize" ? connection.baseUrl : connection.sttBaseUrl;
        const otherUrl = operation === "synthesize" ? connection.sttBaseUrl : connection.baseUrl;
        const recipient = adapters.aiRecipient({
          provider: "openai-compatible",
          use: "voice",
          baseUrl: consent === "other-operation" ? otherUrl : requestedUrl,
        })!;
        const findMany = vi.fn(async () =>
          consent === "missing" ? [] : [{ recipientKey: recipient.key }],
        );
        Object.assign(d.prisma, { aiDataConsent: { findMany } });
        const synthesize = vi.fn(async () => ({
          mimeType: "audio/mpeg",
          bytes: new Uint8Array([1]),
        }));
        const transcribe = vi.fn(async () => ({ text: "Synthetic transcript" }));
        const create = vi
          .spyOn(adapters, "createVoiceProvider")
          .mockReturnValue({ synthesize, transcribe } as never);
        const request =
          operation === "synthesize"
            ? synthesizeVoice(d, actor, { text: "Synthetic speech" })
            : transcribeVoice(d, actor, { audio: new Uint8Array([1]), mimeType: "audio/wav" });
        if (consent === "allowed") {
          await expect(request).resolves.toBeDefined();
          expect(operation === "synthesize" ? synthesize : transcribe).toHaveBeenCalledOnce();
        } else {
          await expect(request).rejects.toMatchObject({
            kind: "FORBIDDEN",
            code: "AI_CONSENT_REQUIRED",
          });
          expect(synthesize).not.toHaveBeenCalled();
          expect(transcribe).not.toHaveBeenCalled();
        }
        expect(findMany).toHaveBeenCalledWith({
          where: {
            userId: actor.userId,
            spaceId: actor.spaceId,
            version: AI_DISCLOSURE_VERSION,
            recipientKey: {
              in: [
                adapters.aiRecipient({
                  provider: "openai-compatible",
                  use: "voice",
                  baseUrl: requestedUrl,
                })!.key,
              ],
            },
          },
          select: { recipientKey: true },
        });
        create.mockRestore();
      }
    },
  );
});
