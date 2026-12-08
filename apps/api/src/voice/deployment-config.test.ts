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
