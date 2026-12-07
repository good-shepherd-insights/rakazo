import {
  ConnectionSetupError,
  ipVersion,
  isCloudMetadataHost,
  isLinkLocalAddress,
  isLoopbackHost,
  isNonPublicAddress,
  normalizeHost,
  normalizeOpenAiCompatibleBaseUrl,
} from "@rakazo/contracts";
import { parseEnvFlag } from "@rakazo/core";

// hand-rolled: HR-95 UNAPPROVED (awaiting owner approval)
export function openAiCompatAllowPublicHosts(
  source: { RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC?: string } = process.env,
): boolean {
  return parseEnvFlag(
    "RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC",
    source.RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC,
    true,
  );
}

export function isPrivateOpenAiCompatibleHostname(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  // mDNS names (`.local`, RFC 6762) name a machine on the local network; as for allowlisted
  // hostnames, every resolved address is still pinned to a non-public one at request time.
  if (
    isLoopbackHost(normalized) ||
    normalized === "host.docker.internal" ||
    normalized.endsWith(".local")
  )
    return true;
  if (isCloudMetadataHost(normalized)) return false;
  if (ipVersion(normalized) !== 0) return isNonPublicAddress(normalized);
  return (process.env.RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS ?? "")
    .split(",")
    .some((entry) => entry.trim() !== "" && normalizeHost(entry.trim()) === normalized);
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  return (
    isCloudMetadataHost(normalized) ||
    (ipVersion(normalized) !== 0 && isLinkLocalAddress(normalized))
  );
}

/**
 * Who may reach which model endpoints. `allowPrivate` comes from
 * operator configuration; absent means deny.
 */
export type OpenAiCompatibleUrlPolicy = { allowPublic?: boolean; allowPrivate?: boolean };

export const PRIVATE_MODEL_ENDPOINT_MESSAGE =
  "Private model endpoints need MCP_ALLOW_PRIVATE_ENDPOINT=true on the API and worker.";

export function assertAllowedOpenAiCompatibleUrl(
  raw: string,
  opts?: OpenAiCompatibleUrlPolicy,
): URL {
  const normalized = normalizeOpenAiCompatibleBaseUrl(raw);
  return assertAllowedOpenAiCompatibleRequestUrl(normalized, opts);
}

/**
 * When an API key will be sent, refuse public http:// endpoints so the Bearer
 * token is not cleartext on the public internet. Private / loopback http stays
 * allowed (local model servers). https:// is always fine for this check.
 */
export function assertHttpsForKeyedOpenAiCompatibleUrl(
  url: URL,
  apiKey: string | undefined | null,
  hasHeaders = false,
): void {
  if (!apiKey?.trim() && !hasHeaders) return;
  if (url.protocol === "https:") return;
  const hostname = normalizeHost(url.hostname);
  if (isPrivateOpenAiCompatibleHostname(hostname)) return;
  throw new ConnectionSetupError(
    hasHeaders
      ? "OpenAI-compatible endpoints that send an API key or custom headers must use HTTPS. Use an https:// URL, or omit the API key and custom headers on a private HTTP endpoint."
      : "OpenAI-compatible endpoints that send an API key must use HTTPS. Use an https:// URL, or omit the API key on a private HTTP endpoint.",
  );
}

export function assertAllowedOpenAiCompatibleRequestUrl(
  raw: string,
  opts?: OpenAiCompatibleUrlPolicy,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectionSetupError("Model server URL must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConnectionSetupError("Model server URL must use http or https");
  }
  if (url.username || url.password) {
    throw new ConnectionSetupError("Model server URL must not contain credentials");
  }
  const hostname = normalizeHost(url.hostname);
  if (isBlockedHostname(hostname)) {
    throw new ConnectionSetupError("Base URL targets a blocked metadata or link-local host");
  }
  if (isPrivateOpenAiCompatibleHostname(hostname)) {
    if (opts?.allowPrivate !== true) throw new ConnectionSetupError(PRIVATE_MODEL_ENDPOINT_MESSAGE);
    return url;
  }
  if (!(opts?.allowPublic ?? openAiCompatAllowPublicHosts())) {
    throw new ConnectionSetupError("Public model endpoints are disabled on this server.");
  }
  return url;
}
