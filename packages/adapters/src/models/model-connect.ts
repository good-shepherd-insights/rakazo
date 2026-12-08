import type { ModelConnectInput, ModelCredential } from "@rakazo/contracts";
import { assertHeaderSafeApiKey, canonicalProviderId } from "@rakazo/contracts";
import { isRetiredProvider } from "./retired-providers.js";

/** The stored secret is the bare key: the new one, else the connection's saved key. */
export function buildModelConnectPlaintext(input: ModelConnectInput, previousKey?: string): string {
  const apiKey = input.apiKey?.trim();
  if (apiKey) {
    if (apiKey.length < 8) throw new Error("API key must contain at least 8 characters");
    assertHeaderSafeApiKey(apiKey);
    return apiKey;
  }
  if (previousKey && previousKey.trim().length >= 8) return previousKey;
  throw new Error("API key must contain at least 8 characters");
}

export function modelCredentialDto(
  row: {
    id: string;
    provider: string;
    label: string;
    /** Whether this connection runs the member's main model. */
    isDefault?: boolean;
    defaultModel?: string | null;
  },
  plaintext?: string,
): ModelCredential {
  const credential: ModelCredential = {
    id: row.id,
    provider: canonicalProviderId(row.provider),
    label: row.label,
    hasKey: Boolean(plaintext?.trim()),
    isDefault: row.isDefault ?? false,
    ...(row.defaultModel ? { modelId: row.defaultModel } : {}),
  };
  if (!plaintext) return credential;
  return {
    ...credential,
    authKind: "api_key",
    ...(isRetiredProvider(row.provider) ? { reconnectRequired: true } : {}),
  };
}
