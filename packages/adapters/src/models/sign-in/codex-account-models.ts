import { buildOpenAICodexOAuthFetch } from "@mastra/code-sdk/providers/openai-codex";
import type { SecretStore } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { CatalogListing } from "../catalog/catalog-listing.js";
import { liveCatalogEntry } from "../catalog/live-catalog.js";
import { isChatModelId } from "../live-model.js";
import { parseModelSecret } from "../model-secret.js";
import type { SpaceCatalogAuth } from "../model-selection.js";
import { CHATGPT_OAUTH_PROVIDER } from "./sign-in-session.js";

// hand-rolled: HR-101 UNAPPROVED (awaiting owner approval)
/** The models a ChatGPT account can call, as the Codex backend lists them for it. */
const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models?client_version=0.169.1";
const READ_TIMEOUT_MS = 12_000;
const MAX_MODELS = 128;
/** Accounts whose lists are kept, oldest dropped first; each kept this long. */
const MAX_ACCOUNTS = 256;
const LIST_TTL_MS = 15 * 60_000;

const lists = new Map<string, { at: number; slugs: Promise<readonly string[] | undefined> }>();

type Deps = { prisma: Pick<PrismaClient, "secret">; secretStore: Pick<SecretStore, "load"> };

/**
 * The account's list over code-sdk's Codex signing fetch, which sends the sign-in's token and
 * account id. Only an unexpired token is used: the list never renews a sign-in (the run's locked
 * refresh does). Undefined when the account has none, the backend does not answer, or it lists
 * no chat model.
 */
async function readAccountModels(plaintext: string) {
  const secret = parseModelSecret(plaintext);
  if (secret.kind !== "oauth" || secret.reconnectRequired) return undefined;
  const { credential } = secret;
  if (!credential.accountId || Date.now() >= credential.expires) return undefined;
  const store = {
    allowEnvironmentFallback: false,
    reload() {},
    get: () => credential,
    getStoredApiKey: () => undefined,
    getApiKey: async () => credential.access,
  };
  const fetch = buildOpenAICodexOAuthFetch({ authStorage: store as never, rewriteUrl: false });
  const response = await fetch(CODEX_MODELS_URL, { signal: deadlineSignal(READ_TIMEOUT_MS) });
  if (!response.ok) return undefined;
  const { models } = (await response.json()) as {
    models?: Array<{ slug?: unknown; visibility?: unknown; supported_in_api?: unknown }>;
  };
  const slugs = (Array.isArray(models) ? models : [])
    .filter((model) => model.visibility === "list" && model.supported_in_api === true)
    .flatMap((model) => (typeof model.slug === "string" ? [model.slug] : []))
    .filter(isChatModelId)
    .slice(0, MAX_MODELS);
  // A list with no chat model in it says nothing usable: it never empties the person's models.
  return slugs.length > 0 ? slugs : undefined;
}

/** One list per stored credential (a renewed token is a new one), kept a while. */
function kept(key: string, read: () => Promise<readonly string[] | undefined>) {
  const cached = lists.get(key);
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.slugs;
  const slugs = read().catch(async (error: unknown) => {
    await bestEffort("read a ChatGPT account's Codex models", Promise.reject(error));
    return undefined;
  });
  lists.delete(key);
  if (lists.size >= MAX_ACCOUNTS) lists.delete(lists.keys().next().value!);
  lists.set(key, { at: Date.now(), slugs });
  return slugs;
}

/** The Codex models the account of this loaded ChatGPT sign-in can call. */
export function codexAccountModels(secretId: string, ciphertext: string, plaintext: string) {
  return kept(`${secretId}:${ciphertext}`, async () => readAccountModels(plaintext));
}

async function storedAccountModels(deps: Deps, userId: string, secretId: string) {
  const row = await deps.prisma.secret.findFirst({
    where: { id: secretId, userId, spaceId: null },
    select: { ciphertext: true },
  });
  if (!row) return undefined;
  return kept(`${secretId}:${row.ciphertext}`, async () =>
    readAccountModels(await deps.secretStore.load(row.ciphertext, secretId)),
  );
}

/**
 * The listing with each Codex model a ChatGPT sign-in governs bounded to that account's own list,
 * and the account's models the catalog does not show (Spark) added. A model whose account list
 * cannot be read keeps the catalog's answer.
 */
export async function withCodexAccountModels(
  deps: Deps,
  userId: string,
  auth: Pick<SpaceCatalogAuth, "byProvider" | "byModel" | "secretIdByProvider" | "secretIdByModel">,
  entries: readonly CatalogListing[],
): Promise<CatalogListing[]> {
  const codex = CHATGPT_OAUTH_PROVIDER;
  const secretOf = (id: string) =>
    (auth.byModel[codex]?.[id] ?? auth.byProvider[codex]) === "oauth"
      ? (auth.secretIdByModel[codex]?.[id] ?? auth.secretIdByProvider[codex])
      : undefined;
  const signIns = [
    secretOf(""),
    ...Object.keys(auth.secretIdByModel[codex] ?? {}).map(secretOf),
  ].filter((id): id is string => id !== undefined);
  const read = new Map<string, readonly string[] | undefined>();
  for (const secretId of new Set(signIns)) {
    read.set(secretId, await storedAccountModels(deps, userId, secretId));
  }
  const listFor = (id: string) => read.get(secretOf(id) ?? "");
  const kept = entries.filter(
    (entry) => entry.provider !== codex || (listFor(entry.id) ?? [entry.id]).includes(entry.id),
  );
  const shown = new Set(kept.filter((entry) => entry.provider === codex).map((entry) => entry.id));
  const offered = [...(listFor("") ?? []), ...Object.keys(auth.secretIdByModel[codex] ?? {})];
  const added = [...new Set(offered)].flatMap((id) => {
    const entry = !shown.has(id) && listFor(id)?.includes(id) && liveCatalogEntry(codex, id);
    return entry ? [entry] : [];
  });
  return [...kept, ...added];
}
