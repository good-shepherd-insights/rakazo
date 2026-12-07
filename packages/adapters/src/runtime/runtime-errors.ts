import {
  isTransientModelError,
  ModelAccountError,
  ModelOutputError,
  TransientModelError,
} from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { LOCAL_PROVIDER_ID } from "../models/local-provider-id.js";

export function sanitizeSensitiveText(message: string) {
  return message
    .replace(/sk-or-v1-[a-zA-Z0-9]+/g, "[redacted]")
    .replace(/sk-[a-zA-Z0-9-]+/g, "[redacted]")
    .replace(/Bearer\s+[^\s"',;&]+/gi, "Bearer [redacted]")
    .replace(/eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "[redacted]")
    .replace(/COMPOSIO_API_KEY[=:]?\s*\S+/gi, "COMPOSIO_API_KEY=[redacted]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|password|secret)\s*[=:]\s*)[^\s"',;&]+/gi,
      "$1[redacted]",
    )
    .replace(/((?:auth|authorization)\s*[=:]\s*)(?!Bearer\b)[^\s"',;&]+/gi, "$1[redacted]");
}

const OPENCODE_SESSION_ERROR = "OpenCode rejected this chat session. Send the message again.";

function looksLikeOpenCodeSessionError(message: string): boolean {
  return (
    /x-opencode-session/i.test(message) ||
    /session\s*(id|header|required|missing|invalid|expired|stale)/i.test(message) ||
    /model is unavailable/i.test(message)
  );
}

const isOpenCodeProvider = (provider: string) =>
  provider === "opencode" || provider === "opencode-go";

/** Endpoints the user or operator runs and configures. */
const OWN_ENDPOINT_PROVIDERS = new Set([OPENAI_COMPATIBLE_PROVIDER_ID, LOCAL_PROVIDER_ID]);

// hand-rolled: HR-15 UNAPPROVED (awaiting owner approval)
/**
 * The failure a model call ended a Mastra run with, with secrets removed, as the error class the
 * run error view reads: the user's provider account, key, plan or model choice
 * (`ModelAccountError`), the model's own unusable output (`ModelOutputError`), one that clears on
 * its own (`TransientModelError`), or a server fault (a plain `Error`).
 */
export function modelFailure(error: unknown, provider: string): Error {
  const raw = error instanceof Error ? error.message : String(error);
  let message = sanitizeSensitiveText(raw);
  if (isOpenCodeProvider(provider) && looksLikeOpenCodeSessionError(message))
    message = OPENCODE_SESSION_ERROR;
  const { kind, recovery, status } = normalizeRunError(message);
  // Output diagnostics can quote generated text that looks like a timeout.
  if (kind === "output") return new ModelOutputError(message);
  // OpenCode drops chat sessions on its side; the next send opens a new one.
  if (isTransientModelError(raw) || message === OPENCODE_SESSION_ERROR)
    return new TransientModelError(message);
  if (kind || recovery) return new ModelAccountError(message);
  // The user's own endpoint refused a request its model or settings cannot take. On a named
  // provider the same rejection more likely means Rakazo built the request wrong.
  if ((status === 400 || status === 422) && OWN_ENDPOINT_PROVIDERS.has(provider))
    return new ModelAccountError(message);
  return new Error(message);
}
