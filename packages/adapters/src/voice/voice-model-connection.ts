import type { SecretStore } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { findModelCredential, findModelCredentialById } from "@rakazo/db";
import {
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../models/model-provider-allowlist.js";
import { loadStoredModelSecret } from "../models/model-selection.js";
import { voiceCatalogEntry } from "./voice-factory.js";

/**
 * A voice connection's secret when it authenticates with one of the account's model connections
 * to the same provider instead of a key of its own. It holds no token: each request reads the
 * model connection, so a reconnect there carries over. Without `credentialId`, as
 * saved before a connection could be chosen, it uses the provider's preferred connection.
 */
export function modelConnectionVoiceSecret(credentialId?: string): string {
  return JSON.stringify(
    credentialId ? { kind: "model_connection", credentialId } : { kind: "model_connection" },
  );
}

/** The model connection a voice secret names, or undefined when the secret is a key. */
export function parseModelConnectionVoiceSecret(
  plaintext: string,
): { credentialId?: string } | undefined {
  // A pasted key is never parsed: only the exact shape written above counts.
  if (!plaintext.startsWith('{"kind":"model_connection"')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || !("kind" in parsed)) return undefined;
  if (parsed.kind !== "model_connection") return undefined;
  const credentialId = "credentialId" in parsed ? parsed.credentialId : undefined;
  if (credentialId !== undefined && (typeof credentialId !== "string" || !credentialId)) {
    return undefined;
  }
  // Anything but exactly what modelConnectionVoiceSecret writes, such as an extra field, is a key.
  if (plaintext !== modelConnectionVoiceSecret(credentialId)) return undefined;
  return credentialId ? { credentialId } : {};
}

export function isModelConnectionVoiceSecret(plaintext: string): boolean {
  return parseModelConnectionVoiceSecret(plaintext) !== undefined;
}

export type VoiceKeyDeps = {
  prisma: Pick<
    PrismaClient,
    "$transaction" | "secret" | "userModelCredential" | "userModelPreference"
  >;
  secretStore: Pick<SecretStore, "load" | "put">;
};

/**
 * The bearer a voice adapter sends: the stored key, or the key of the account's model connection
 * to the provider.
 */
export async function resolveVoiceKey(
  deps: VoiceKeyDeps,
  scope: { userId: string; spaceId: string },
  provider: string,
  plaintext: string,
): Promise<string> {
  // Only a provider the catalog lets use the model connection may; elsewhere it is a pasted key.
  const link = parseModelConnectionVoiceSecret(plaintext);
  if (!link || !voiceCatalogEntry(provider)?.modelConnection) return plaintext;
  // A model connection the deployment's allowlist refuses is not borrowed for voice either.
  if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
    throw new VoiceAccountError(undefined, MODEL_PROVIDER_NOT_ALLOWED_ERROR);
  }
  const missing = () =>
    new VoiceAccountError(
      undefined,
      `Connect ${voiceCatalogEntry(provider)?.name ?? provider} in Models settings.`,
    );
  const owner = { userId: scope.userId };
  const credential = link.credentialId
    ? await findModelCredentialById(deps.prisma, owner, link.credentialId, provider)
    : await findModelCredential(deps.prisma, owner, provider);
  if (!credential) throw missing();
  const secret = await loadStoredModelSecret(
    deps.prisma,
    deps.secretStore,
    scope.userId,
    credential.secretId,
  );
  if (secret.status === "missing") throw missing();
  if (secret.status === "unreadable")
    throw new Error("Stored model credential is corrupt. Connect the provider again.");
  if (!secret.plaintext) throw missing();
  return secret.plaintext;
}
