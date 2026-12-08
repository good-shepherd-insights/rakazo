import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { canonicalProviderId, usableModelId } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { chooseModelCredential, findModelCredential, findModelCredentialById } from "@rakazo/db";
import {
  getAvailableThinkingLevelsForModel,
  getModelReasoningOptions,
  getProviderConfig,
} from "../providers/agent-runtime/mastra/mastra-model-registry.js";
import {
  MODEL_PROVIDER_NOT_ALLOWED_ERROR,
  modelProviderAllowed,
  modelProviderAllowlist,
} from "./model-provider-allowlist.js";

export type ModelCredential = Awaited<ReturnType<typeof findModelCredential>>;

export function isCatalogModelChoice(provider: string, modelId: string) {
  return Boolean(getProviderConfig(canonicalProviderId(provider))?.models.includes(modelId));
}

/** A model a connection of this provider can be told to run: any id at a provider Mastra lists. */
export function isOfferedModelChoice(provider: string, _modelId: string): boolean {
  return getProviderConfig(canonicalProviderId(provider)) !== undefined;
}

export function defaultCatalogModelId(provider: string): string | null {
  const id = canonicalProviderId(provider);
  return usableModelId(getProviderConfig(id)?.models[0]);
}

/** A run pinned to a provider the user has no connection for. */
export const PINNED_PROVIDER_NOT_CONNECTED = "Connect that model provider first";
export const UNKNOWN_PROVIDER_MODEL = "Unknown model for that provider";

export const UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE =
  "This model is not available with your current sign-in. Choose another model in Settings.";

type ModelCredentialAuthKind = "api_key";

export class UnavailableModelForAuthError extends Error {
  constructor(message = UNAVAILABLE_MODEL_FOR_AUTH_MESSAGE) {
    super(message);
    this.name = "UnavailableModelForAuthError";
  }
}

/** A saved model connection's secret was removed after it was chosen. */
export class ModelConnectionGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelConnectionGoneError";
  }
}

type SpaceCatalogAuth = {
  byProvider: Partial<Record<string, ModelCredentialAuthKind>>;
  /** Model-specific kinds. `"disconnected"` blocks the provider fallback. */
  byModel: Partial<
    Record<string, Partial<Record<string, ModelCredentialAuthKind | "disconnected">>>
  >;
};

/**
 * Auth kinds for the credentials `chooseModelCredential` would select in this space.
 * Each catalog model uses the preference that owns that model id, then the provider
 * preference, then the newest account credential. An unreadable selected secret stays
 * disconnected instead of falling through to an older key.
 */
export async function modelCredentialAuthKindsForSpace(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  scope: Pick<Actor, "userId" | "spaceId">,
): Promise<SpaceCatalogAuth> {
  const allowlist = modelProviderAllowlist();
  // Start with connections so a concurrent detach can only leave an empty list of preferences.
  const accountRows = await prisma.userModelCredential.findMany({
    where: { userId: scope.userId },
    select: {
      id: true,
      provider: true,
      secretId: true,
      updatedAt: true,
      createdAt: true,
      userPreferences: {
        select: { modelId: true, thinkingLevel: true, updatedAt: true },
      },
    },
  });
  // Filter refused providers before loading secrets for catalog choices.
  const rows =
    allowlist === null
      ? accountRows
      : accountRows.filter((row) => modelProviderAllowed(allowlist, row.provider));
  const credentials = rows.map(({ userPreferences, ...credential }) => credential);
  const preferences = rows.flatMap(({ userPreferences, ...credential }) =>
    userPreferences.map((preference) => ({ ...preference, credential })),
  );
  const connectedProviders = new Set(
    credentials.map((credential) => canonicalProviderId(credential.provider)),
  );
  const selections: Array<{
    provider: string;
    modelId: string;
    secretId: string;
    modelSpecific: boolean;
  }> = [];
  const slots = [
    ...[...connectedProviders].flatMap((provider) =>
      (getProviderConfig(provider)?.models ?? []).map((id: string) => ({ provider, id })),
    ),
    ...preferences.flatMap((preference) =>
      preference.modelId
        ? [
            {
              provider: canonicalProviderId(preference.credential.provider),
              id: preference.modelId,
            },
          ]
        : [],
    ),
  ];
  for (const entry of slots) {
    if (!connectedProviders.has(entry.provider)) continue;
    const choice = chooseModelCredential({
      provider: entry.provider,
      modelId: entry.id,
      preferences,
      credentials,
    });
    if (!choice) continue;
    const secretId =
      choice.source === "preference"
        ? choice.preference.credential.secretId
        : choice.credential.secretId;
    const requestedModelId = usableModelId(entry.id);
    selections.push({
      provider: entry.provider,
      modelId: entry.id,
      secretId,
      modelSpecific:
        choice.source === "preference" &&
        requestedModelId !== null &&
        choice.preference.modelId === requestedModelId,
    });
  }
  const empty: SpaceCatalogAuth = { byProvider: {}, byModel: {} };
  if (selections.length === 0) return empty;

  // Every catalog model of a provider shares one secret; load each once per operation.
  const kindBySecretId = new Map<string, Promise<ModelCredentialAuthKind | undefined>>();
  const decryptKind = async (secretId: string): Promise<ModelCredentialAuthKind | undefined> =>
    (await loadStoredModelSecret(prisma, secretStore, scope.userId, secretId)).status === "loaded"
      ? "api_key"
      : undefined;
  const readKind = (secretId: string): Promise<ModelCredentialAuthKind | undefined> => {
    if (!kindBySecretId.has(secretId)) kindBySecretId.set(secretId, decryptKind(secretId));
    return kindBySecretId.get(secretId)!;
  };

  const auth = empty;
  for (const selection of selections) {
    const kind = await readKind(selection.secretId);
    if (selection.modelSpecific) {
      const models = auth.byModel[selection.provider] ?? {};
      models[selection.modelId] = kind ?? "disconnected";
      auth.byModel[selection.provider] = models;
      continue;
    }
    if (kind) auth.byProvider[selection.provider] = kind;
  }
  return auth;
}

/** Ready credential to save as the space default: the first ready one in `orderedIds`. */
export function selectDefaultCredentialId(input: {
  orderedIds: readonly string[];
  readyIds: readonly string[];
}): string | undefined {
  const ready = new Set(input.readyIds);
  return input.orderedIds.find((id) => ready.has(id));
}

export type StoredModelAuthRead = { status: "ready" } | { status: "unreadable" };

export type LoadedModelSecret =
  | { status: "missing" }
  | { status: "unreadable"; ciphertext: string }
  | { status: "loaded"; ciphertext: string; plaintext: string };

/**
 * Read a user's account-wide model secret. A missing row or an undecryptable ciphertext is
 * reported, not thrown; a store outage (`SecretStoreUnavailableError`) propagates.
 */
export async function loadStoredModelSecret(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
): Promise<LoadedModelSecret> {
  const secret = await prisma.secret.findFirst({
    where: { id: secretId, userId, spaceId: null },
    select: { id: true, ciphertext: true },
  });
  if (!secret) return { status: "missing" };
  try {
    const stored = await secretStore.load(secret.ciphertext, secret.id);
    // compat-shim(after v0.20.0): connections saved before keys were stored bare
    const plaintext = stored.startsWith("{")
      ? (JSON.parse(stored) as { key?: string }).key
      : stored;
    if (plaintext === undefined) return { status: "unreadable", ciphertext: secret.ciphertext };
    return { status: "loaded", ciphertext: secret.ciphertext, plaintext };
  } catch (error) {
    if (error instanceof SecretStoreUnavailableError) throw error;
    return { status: "unreadable", ciphertext: secret.ciphertext };
  }
}

/** Load credential auth outside transactions; retain the ref for a transactional recheck. */
export async function prepareStoredModelAuth(
  prisma: Pick<PrismaClient, "secret">,
  secretStore: Pick<SecretStore, "load">,
  userId: string,
  secretId: string,
): Promise<{ ref: string | null; auth: StoredModelAuthRead }> {
  const secret = await loadStoredModelSecret(prisma, secretStore, userId, secretId);
  if (secret.status === "missing") return { ref: null, auth: { status: "unreadable" } };
  if (secret.status === "unreadable") {
    return { ref: secret.ciphertext, auth: { status: "unreadable" } };
  }
  return { ref: secret.ciphertext, auth: { status: "ready" } };
}

export async function readStoredModelAuth(
  ...args: Parameters<typeof prepareStoredModelAuth>
): Promise<StoredModelAuthRead> {
  return (await prepareStoredModelAuth(...args)).auth;
}

export type ConnectedModelResolution = {
  /** The connection a role row is pinned to; nothing else may serve it. */
  credentialId?: string | null;
  /** A bot's connection: it serves the model when the member owns it, else selection runs as usual. */
  preferredCredentialId?: string | null;
};

/** Keep space/model ownership first, then use another connection that explicitly enables the id. */
export async function findConnectedModelCredential(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId?: string | null,
  resolution: ConnectedModelResolution = {},
): Promise<ModelCredential> {
  if (resolution.credentialId)
    return findModelCredentialById(prisma, actor, resolution.credentialId, provider);
  if (resolution.preferredCredentialId) {
    const preferred = await findModelCredentialById(
      prisma,
      actor,
      resolution.preferredCredentialId,
      provider,
    );
    if (preferred) return preferred;
  }
  return findModelCredential(prisma, actor, provider, modelId);
}

/** Whether runtime selection finds a readable connection that does not require sign-in again. */
export async function hasReadyModelCredential(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  resolution: ConnectedModelResolution = {},
): Promise<boolean> {
  const credential = await findConnectedModelCredential(
    prisma,
    secretStore,
    actor,
    provider,
    modelId,
    resolution,
  );
  if (!credential) return false;
  if (validateSelectedModelChoice(provider, modelId, credential)) return false;
  const auth = await readStoredModelAuth(prisma, secretStore, actor.userId, credential.secretId);
  return auth.status === "ready";
}

export type BotModelChangeDeps = {
  prisma: PrismaClient;
  secretStore: Pick<SecretStore, "load">;
  /** The space's default model, used for the thinking-level check when the bot has none. */
  defaultModel: () => Promise<{ provider: string | null; model: string | null }>;
};

export type BotModelChangeResult =
  | { ok: true; provider: string | null; model: string | null; thinkingLevel: string | null }
  | { ok: false; error: string };

/**
 * The rules for changing a bot's model and thinking level. `provider` and `model`
 * are the values the bot will have; `current` is what it has now. Settings resend
 * the saved model on every save, so the model checks run only when it changes.
 */
export async function validateBotModelChange(
  deps: BotModelChangeDeps,
  input: {
    userId: string;
    spaceId: string;
    provider: string | null;
    model: string | null;
    thinkingLevel?: string | null;
    /** The member's own connection to run the model on. */
    credentialId?: string | null;
    current?: { provider: string | null; model: string | null; credentialId?: string | null };
  },
): Promise<BotModelChangeResult> {
  const scope = { userId: input.userId, spaceId: input.spaceId };
  const { provider, model } = input;
  const credentialId = input.credentialId ?? null;
  const changing =
    provider !== input.current?.provider ||
    model !== input.current?.model ||
    credentialId !== (input.current?.credentialId ?? null);
  if (changing && provider && model) {
    if (!modelProviderAllowed(modelProviderAllowlist(), provider)) {
      return { ok: false, error: MODEL_PROVIDER_NOT_ALLOWED_ERROR };
    }
    const credential = await findConnectedModelCredential(
      deps.prisma,
      deps.secretStore,
      scope,
      provider,
      model,
      { credentialId },
    );
    if (!credential) return { ok: false, error: PINNED_PROVIDER_NOT_CONNECTED };
    if (!isOfferedModelChoice(provider, model) && credential.defaultModel !== model) {
      return { ok: false, error: UNKNOWN_PROVIDER_MODEL };
    }
  }
  const thinkingLevel = input.thinkingLevel ?? null;
  if (thinkingLevel) {
    const defaults = provider && model ? null : await deps.defaultModel();
    const effectiveProvider = provider ?? defaults?.provider;
    const effectiveModelId = model ?? defaults?.model;
    if (effectiveProvider && effectiveModelId) {
      const { allowed } = prepareAllowedThinkingLevels(effectiveProvider, effectiveModelId);
      if (allowed && !allowed.includes(thinkingLevel)) {
        return { ok: false, error: `Thinking level must be one of: ${allowed.join(", ")}` };
      }
    }
  }
  return { ok: true, provider, model, thinkingLevel };
}

/** Thinking levels a caller may set for a provider/model: Mastra's for a listed model, else no check. */
export function prepareAllowedThinkingLevels(
  provider: string,
  modelId: string,
): { allowed: string[] | undefined } {
  const id = `${canonicalProviderId(provider)}/${modelId}`;
  const options = getModelReasoningOptions(id);
  return { allowed: options && getAvailableThinkingLevelsForModel(id, options) };
}

export async function validateConnectedModelChoice(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  actor: Pick<Actor, "userId" | "spaceId">,
  provider: string,
  modelId: string,
  resolution: ConnectedModelResolution = {},
) {
  const credential = await findConnectedModelCredential(
    prisma,
    secretStore,
    actor,
    provider,
    modelId,
    resolution,
  );
  return validateSelectedModelChoice(provider, modelId, credential);
}

function validateSelectedModelChoice(
  provider: string,
  modelId: string,
  credential: ModelCredential,
) {
  if (!credential) return PINNED_PROVIDER_NOT_CONNECTED;
  if (!usableModelId(modelId)) return UNKNOWN_PROVIDER_MODEL;
  return isOfferedModelChoice(provider, modelId) ? undefined : UNKNOWN_PROVIDER_MODEL;
}

export type ModelChoice = {
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  /** The bot's preferred connection for its model. */
  modelCredentialId?: string | null;
};

/**
 * The model a queued run will use. `modelPinned` is the choice captured when the
 * run was created. Model columns written later only record the attempt, so a
 * routine that follows its bot still follows the bot after a resume.
 */
export function runModelChoice(
  run: ModelChoice & { modelPinned?: boolean },
  bot: ModelChoice,
): ModelChoice {
  if (run.modelPinned && run.modelProvider && usableModelId(run.modelId)) {
    return {
      modelProvider: run.modelProvider,
      modelId: run.modelId,
      thinkingLevel: run.thinkingLevel,
    };
  }
  return {
    modelProvider: bot.modelProvider,
    modelId: bot.modelId,
    thinkingLevel: bot.thinkingLevel,
    ...(bot.modelCredentialId ? { modelCredentialId: bot.modelCredentialId } : {}),
  };
}

/** The model columns a routine's run starts with; empty when it follows the bot. */
export function routineRunModelPin(routine: ModelChoice): {
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string | null;
  modelPinned?: true;
} {
  if (!routine.modelProvider || !routine.modelId) return {};
  return {
    modelProvider: routine.modelProvider,
    modelId: routine.modelId,
    thinkingLevel: routine.thinkingLevel,
    modelPinned: true,
  };
}

/**
 * One inbound delivery is one turn. Pin a model only when every routine in that
 * delivery chose the same one; mixed choices stay on the bot's model.
 */
export function inboundRoutineModelPin(routines: readonly ModelChoice[]) {
  const pins = routines.map((routine) => routineRunModelPin(routine));
  const first = pins[0];
  if (!first) return {};
  const agreed = pins.every(
    (pin) =>
      pin.modelPinned === first.modelPinned &&
      pin.modelProvider === first.modelProvider &&
      pin.modelId === first.modelId &&
      (pin.thinkingLevel ?? null) === (first.thinkingLevel ?? null),
  );
  return agreed ? first : {};
}

/** Why a pinned model cannot run on the credential that was found for it. */
export function pinnedModelCredentialError(
  choice: ModelChoice,
  credential: { defaultModel: string | null } | null,
): string | undefined {
  if (!choice.modelProvider || !usableModelId(choice.modelId)) return undefined;
  if (!credential) return PINNED_PROVIDER_NOT_CONNECTED;
  const modelId = usableModelId(choice.modelId);
  if (
    modelId &&
    !isOfferedModelChoice(choice.modelProvider, modelId) &&
    credential.defaultModel !== modelId
  ) {
    return UNKNOWN_PROVIDER_MODEL;
  }
  return undefined;
}
