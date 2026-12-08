import { ORPCError } from "@orpc/server";
import {
  assertModelProviderAllowed,
  buildModelConnectPlaintext,
  defaultCatalogModelId,
  loadStoredModelSecret,
  modelCredentialDto,
  releaseRoutineBackoffs,
} from "@rakazo/adapters";
import type { Actor, ModelConnectInput, SettingsScope } from "@rakazo/contracts";
import { storedProviderIds, usableModelId } from "@rakazo/contracts";
import { sanitizeModelConnectionError } from "@rakazo/core";
import {
  deleteUnreferencedCredentialSecret,
  findNewestUserModelCredential,
  getModelRole,
  modelCredentialProviderFilter,
  modelRoleTarget,
  Prisma,
  runAsSystem,
  saveModelPreference,
  withTransactionRetry,
  writeModelRole,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";

/**
 * The connection a save updates: the named one, none for a new one, or the provider's
 * newest for apps that predate several connections per provider.
 */
async function modelConnectionTarget(
  deps: RouterDeps,
  actor: Actor,
  provider: string,
  credentialId: string | null | undefined,
) {
  if (credentialId === null) return null;
  if (credentialId === undefined)
    return findNewestUserModelCredential(deps.prisma, actor.userId, provider);
  const credential = await deps.prisma.userModelCredential.findFirst({
    where: {
      id: credentialId,
      userId: actor.userId,
      provider: modelCredentialProviderFilter(provider),
    },
  });
  if (!credential) throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
  return credential;
}

/** `base`, or `base 2`, `base 3`… when another connection already has that name. */
export function nextConnectionLabel(base: string, taken: readonly string[]): string {
  const names = new Set(taken.map((label) => label.trim().toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  let index = 2;
  while (names.has(`${base} ${index}`.toLowerCase())) index += 1;
  return `${base} ${index}`;
}

type ModelCredentialInput = {
  provider: string;
  /** The connection to update, or null to add one. */
  credentialId: string | null;
  plaintext: string;
  label?: string;
  modelId?: string;
  /** False keeps the current main model. */
  makeDefault?: boolean;
  /** Which copy of the member's models makeDefault sets; omitted means the one that applies. */
  scope?: SettingsScope;
  signal?: AbortSignal;
  /** Becomes the main model only while there is none. */
  keepExistingDefault?: boolean;
  /** The stored copy whose settings this replacement preserves. */
  expectedSecret?: { id: string; ciphertext: string | null };
};

export async function prepareModelCredential(
  deps: RouterDeps,
  actor: Actor,
  input: ModelCredentialInput,
) {
  throwIfAborted(input.signal);
  assertModelProviderAllowed(input.provider);
  const defaultModel =
    usableModelId(input.modelId) ??
    defaultCatalogModelId(input.provider) ??
    usableModelId(deps.env.defaultModel);
  const stored = await deps.secrets.put(input.plaintext, {
    operationId: "cred",
    traceId: "cred",
    spaceId: actor.spaceId,
    userId: actor.userId,
    signal: input.signal ?? new AbortController().signal,
  });
  return { stored, defaultModel };
}

/** Create-only: null when the provider is already connected. */
export async function createImportedModelCredential(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: ModelCredentialInput,
  prepared: Awaited<ReturnType<typeof prepareModelCredential>>,
) {
  const existing = await tx.userModelCredential.findFirst({
    where: { userId: actor.userId, provider: { in: storedProviderIds(input.provider) } },
    select: { id: true },
  });
  if (existing) return null;
  return writeModelCredential(tx, actor, input, prepared);
}

async function writeModelCredential(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: ModelCredentialInput,
  prepared: Awaited<ReturnType<typeof prepareModelCredential>>,
) {
  const { stored, defaultModel } = prepared;
  throwIfAborted(input.signal);
  const existing = input.credentialId
    ? await tx.userModelCredential.findFirst({
        where: {
          id: input.credentialId,
          userId: actor.userId,
          provider: { in: storedProviderIds(input.provider) },
        },
      })
    : null;
  // A connection removed while this save was in flight stays removed.
  if (input.credentialId && !existing)
    throw new ORPCError("NOT_FOUND", { message: "Connection not found" });
  if (existing && input.expectedSecret) {
    const current = await tx.secret.findFirst({
      where: { id: existing.secretId, userId: actor.userId, spaceId: null },
      select: { ciphertext: true },
    });
    if (
      existing.secretId !== input.expectedSecret.id ||
      (current?.ciphertext ?? null) !== input.expectedSecret.ciphertext
    )
      throw new ORPCError("CONFLICT", { message: "Model credentials changed; retry." });
  }
  throwIfAborted(input.signal);
  const secret = await tx.secret.create({
    data: {
      id: stored.id,
      userId: actor.userId,
      spaceId: null,
      kind: "model",
      ciphertext: stored.ciphertext,
    },
  });
  throwIfAborted(input.signal);
  const credential = !existing
    ? await tx.userModelCredential.create({
        data: {
          userId: actor.userId,
          provider: input.provider,
          label: nextConnectionLabel(
            input.label?.trim() || input.provider,
            (
              await tx.userModelCredential.findMany({
                where: { userId: actor.userId },
                select: { label: true },
              })
            ).map((row) => row.label),
          ),
          secretId: secret.id,
        },
      })
    : await tx.userModelCredential.update({
        where: { id: existing.id },
        // A new key or sign-in keeps the connection's name.
        data: { secretId: secret.id },
      });
  throwIfAborted(input.signal);
  const target = await modelRoleTarget(tx, actor, input.scope);
  const mainRole = await getModelRole(tx, target, "main");
  const runsMain = mainRole.primary?.credentialId === credential.id;
  // Only an explicit main-model connect changes a role. Omitted means yes for older apps.
  const becomesMain =
    input.makeDefault !== false &&
    Boolean(defaultModel) &&
    (!input.keepExistingDefault || !mainRole.primary);
  // A main-model connect keeps the effort its model already had.
  const ownThinking = becomesMain
    ? ((
        await writeModelRole(tx, target, "main", {
          primary: {
            provider: input.provider,
            modelId: defaultModel!,
            credentialId: credential.id,
          },
        })
      ).primary?.thinkingLevel ?? null)
    : null;
  // The connection's own model; a save for another purpose keeps the one running chat.
  if (becomesMain || !runsMain)
    await saveModelPreference(tx, actor, credential.id, defaultModel, ownThinking);
  throwIfAborted(input.signal);
  if (existing) {
    await deleteUnreferencedCredentialSecret(tx, {
      credentialKind: "model",
      credentialId: existing.id,
      secretId: existing.secretId,
    });
    throwIfAborted(input.signal);
  }
  return { ...credential, isDefault: becomesMain || runsMain, defaultModel };
}

async function persistModelCredential(deps: RouterDeps, actor: Actor, input: ModelCredentialInput) {
  const prepared = await prepareModelCredential(deps, actor, input);
  throwIfAborted(input.signal);
  const cred = await withTransactionRetry(() =>
    deps.prisma.$transaction((tx) => writeModelCredential(tx, actor, input, prepared), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    }),
  );
  // The connection is the account's, so the routines it held are released in every Space.
  // Not awaited: the save is done, and an account with many held routines must not wait on them.
  void bestEffort(
    "release routines held for a refused model account",
    runAsSystem("release routines held for a refused model account", () =>
      releaseRoutineBackoffs(
        { prisma: deps.prisma, jobs: deps.jobs, events: deps.events },
        actor.userId,
      ),
    ),
  );
  return modelCredentialDto(cred, input.plaintext);
}

type ConnectionCredentials = { apiKey?: string; headers?: Record<string, string> };

/**
 * What a client is told when a connection attempt fails. Every credential the attempt could have
 * sent is hidden here, so a client that does not hide them itself never receives them.
 */
export function modelConnectionErrorMessage(
  error: unknown,
  fallback: string,
  ...attempted: ConnectionCredentials[]
): string {
  if (!(error instanceof Error)) return fallback;
  const headerValues = attempted.flatMap(({ headers }) => Object.values(headers ?? {}));
  // The sanitizer only masks short values as whole words, but a provider can echo one anywhere.
  if (headerValues.some((value) => value.trim().length < 8)) return fallback;
  return sanitizeModelConnectionError(error.message, [
    ...attempted.map(({ apiKey }) => apiKey),
    ...headerValues,
  ]);
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}

export function createModelConnector(deps: RouterDeps) {
  const verifyModelConnection = async (
    actor: Actor,
    input: ModelConnectInput,
    signal: AbortSignal | undefined,
  ) => {
    // Before the submitted endpoint is contacted, not after: a blocked provider is not
    // probed, and its refusal is not replaced by whatever the probe would have said.
    assertModelProviderAllowed(input.provider);
    const credential = await modelConnectionTarget(deps, actor, input.provider, input.credentialId);
    let plaintext: string;
    let expectedSecret: ModelCredentialInput["expectedSecret"];
    // What the request carries, then the saved key it may reuse, once it is read.
    const attempted: ConnectionCredentials[] = [input];
    try {
      let previousKey: string | undefined;
      if (credential) {
        const secret = await loadStoredModelSecret(
          deps.prisma,
          deps.secrets,
          actor.userId,
          credential.secretId,
        );
        expectedSecret = {
          id: credential.secretId,
          ciphertext: secret.status === "missing" ? null : secret.ciphertext,
        };
        if (secret.status === "loaded") {
          previousKey = secret.plaintext;
          attempted.push({ apiKey: secret.plaintext });
        }
        // Explicit key replacement must still succeed when the prior ciphertext is unreadable.
        else if (secret.status === "unreadable" && input.apiKey === undefined)
          throw new Error("Stored model credential is corrupt. Connect the provider again.");
      }
      plaintext = buildModelConnectPlaintext(input, previousKey);
      if (input.apiKey?.trim()) {
        const modelId = usableModelId(input.modelId) ?? defaultCatalogModelId(input.provider);
        if (modelId && deps.modelConnectionCheck) {
          await deps.modelConnectionCheck(
            { provider: input.provider, id: modelId, apiKey: plaintext },
            { signal },
          );
        }
      }
    } catch (error) {
      throw new ORPCError("BAD_REQUEST", {
        message: modelConnectionErrorMessage(error, "Invalid model connection", ...attempted),
      });
    }
    return { plaintext, credential, expectedSecret };
  };
  const connectModelCredential = async (
    actor: Actor,
    input: ModelConnectInput,
    signal: AbortSignal | undefined,
  ) => {
    const { plaintext, credential, expectedSecret } = await verifyModelConnection(
      actor,
      input,
      signal,
    );
    return persistModelCredential(deps, actor, {
      provider: input.provider,
      credentialId: credential?.id ?? null,
      plaintext,
      expectedSecret,
      label: input.label,
      modelId: input.modelId,
      makeDefault: input.makeDefault,
      scope: input.scope,
      signal,
    });
  };
  return { verifyModelConnection, connectModelCredential };
}
