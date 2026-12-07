import { xaiOAuthProvider } from "@mastra/code-sdk/auth/providers/xai";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceKeyDeps } from "../../voice/voice-model-connection.js";
import { modelConnectionVoiceSecret, resolveVoiceKey } from "../../voice/voice-model-connection.js";
import { parseModelSecret, serializeModelSecret } from "../model-secret.js";
import { StoredSignIn } from "./sign-in-refresh.js";

const scope = { userId: "user-1", spaceId: "space-1" };
const expired = { type: "oauth" as const, access: "a", refresh: "r", expires: 1 };
const plaintext = serializeModelSecret({ kind: "oauth", credential: expired });

/** One stored xAI sign-in, with a lock that runs its work at once; what was written to it. */
function storedRow(secretId: string, stored = plaintext) {
  const written: string[] = [];
  const prisma = {
    $executeRaw: async () => 0,
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(prisma),
    secret: {
      findFirst: async () => ({ id: secretId, ciphertext: "cipher" }),
      update: async () => ({}),
    },
    userModelCredential: {
      findMany: async () => [
        {
          id: "cred-1",
          userId: scope.userId,
          provider: "xai",
          label: "xAI",
          secretId,
          createdAt: new Date(1),
          updatedAt: new Date(1),
        },
      ],
    },
    userModelPreference: { findMany: async () => [] },
    deploymentSettings: { findUnique: async () => null },
  } as unknown as PrismaClient;
  const secretStore = {
    load: async () => written.at(-1) ?? stored,
    put: async (next: string) => {
      written.push(next);
      return { id: secretId, ref: "next", ciphertext: "next" };
    },
  };
  return { prisma, secretStore, written };
}

/** xAI's token endpoint answering `answer`; code-sdk's refresh is its only caller. */
function xaiAnswers(answer = () => Response.json({ access_token: "fresh", expires_in: 3600 })) {
  const endpoint = vi.fn(async () => answer());
  vi.stubGlobal("fetch", endpoint);
  return endpoint;
}

const store = (row: ReturnType<typeof storedRow>) =>
  new StoredSignIn(row.prisma, row.secretStore, scope, "secret-1", "xai", expired);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a stored sign-in's store", () => {
  it("renews an expired token with code-sdk's refresh and stores the new tokens", async () => {
    xaiAnswers();
    const row = storedRow("secret-1");
    const signIn = store(row);
    await expect(signIn.getApiKey("xai")).resolves.toBe("fresh");
    expect(parseModelSecret(row.written[0] ?? "")).toMatchObject({
      kind: "oauth",
      credential: { access: "fresh", refresh: "r" },
    });
    expect(signIn.get("xai")).toMatchObject({ access: "fresh" });
  });

  it("adopts tokens another process stored meanwhile instead of spending the refresh token", async () => {
    const endpoint = xaiAnswers();
    const fresh = { ...expired, access: "stored-fresh", expires: Date.now() + 3_600_000 };
    const row = storedRow("secret-1", serializeModelSecret({ kind: "oauth", credential: fresh }));
    await expect(store(row).getApiKey("xai")).resolves.toBe("stored-fresh");
    expect(endpoint).not.toHaveBeenCalled();
    expect(row.written).toEqual([]);
  });

  it("keeps the stored tokens when the provider refuses the refresh", async () => {
    xaiAnswers(() => new Response("", { status: 401 }));
    const row = storedRow("secret-1");
    await expect(store(row).getApiKey("xai")).rejects.toThrow("xAI token refresh failed: 401");
    expect(row.written).toEqual([]);
  });

  it("refreshes a voice key's linked sign-in with code-sdk's steps", async () => {
    const endpoint = xaiAnswers();
    const codeSdk = vi.spyOn(xaiOAuthProvider, "refreshToken");
    const { prisma, secretStore, written } = storedRow("secret-voice");
    await expect(
      resolveVoiceKey(
        { prisma, secretStore } as unknown as VoiceKeyDeps,
        scope,
        "xai",
        modelConnectionVoiceSecret(),
      ),
    ).resolves.toBe("fresh");
    expect(endpoint).toHaveBeenCalledOnce();
    expect(written).toHaveLength(1);
    expect(codeSdk).toHaveBeenCalledOnce();
  });
});
