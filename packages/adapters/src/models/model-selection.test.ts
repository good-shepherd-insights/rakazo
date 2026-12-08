import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ThinkingLevelSchema } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  getAvailableThinkingLevelsForModel,
  getModelReasoningOptions,
} from "../providers/agent-runtime/mastra/mastra-model-registry.js";
import { selectConfiguredModel } from "./model-roles.js";
import {
  findConnectedModelCredential,
  inboundRoutineModelPin,
  loadStoredModelSecret,
  modelCredentialAuthKindsForSpace,
  pinnedModelCredentialError,
  readStoredModelAuth,
  routineRunModelPin,
  runModelChoice,
  selectDefaultCredentialId,
  validateBotModelChange,
  validateConnectedModelChoice,
} from "./model-selection.js";

function credential(provider: string, defaultModel: string | null) {
  return {
    id: `credential-${provider}`,
    userId: "user-1",
    provider,
    label: provider,
    secretId: `secret-${provider}`,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    defaultModel,
    thinkingLevel: null,
  };
}

const bot = { modelProvider: "bot-provider", modelId: "bot-model", thinkingLevel: "high" };

describe("routine model pin", () => {
  const routine = {
    modelProvider: "routine-provider",
    modelId: "routine-model",
    thinkingLevel: "low",
  };

  it("pins the routine's own model onto its run", () => {
    expect(routineRunModelPin(routine)).toEqual({
      modelProvider: "routine-provider",
      modelId: "routine-model",
      thinkingLevel: "low",
      modelPinned: true,
    });
  });

  it("pins nothing when the routine follows the bot", () => {
    expect(routineRunModelPin({ modelProvider: null, modelId: null, thinkingLevel: null })).toEqual(
      {},
    );
    expect(
      routineRunModelPin({ modelProvider: "routine-provider", modelId: null, thinkingLevel: null }),
    ).toEqual({});
  });

  it("runs a routine turn on the model pinned to its run", () => {
    const choice = runModelChoice({ modelPinned: true, ...routine }, bot);
    expect(choice).toEqual(routine);
    expect(
      selectConfiguredModel({
        main: null,
        defaults: {},
        override: choice,
        overrideCredential: credential("routine-provider", "stored-model"),
      }),
    ).toMatchObject({ provider: "routine-provider", id: "routine-model", thinkingLevel: "low" });
  });

  it("keeps a pinned run on its model after the routine is edited or deleted", () => {
    // The routine row is gone or changed; the run still carries what it fired with.
    expect(runModelChoice({ modelPinned: true, ...routine }, bot)).toEqual(routine);
  });

  it("falls back to the bot for a routine run without a pinned model", () => {
    expect(
      runModelChoice(
        { modelPinned: false, modelProvider: null, modelId: null, thinkingLevel: null },
        bot,
      ),
    ).toEqual(bot);
  });

  it("follows the bot when a routine run only recorded the model an attempt used", () => {
    expect(runModelChoice({ modelPinned: false, ...routine }, bot)).toEqual(bot);
  });

  it("ignores run model columns that belong to an ordinary run", () => {
    // Ordinary runs record the model they used; that record is not an override.
    expect(runModelChoice(routine, bot)).toEqual(bot);
  });

  it("pins an inbound delivery only when every routine chose the same model", () => {
    expect(inboundRoutineModelPin([routine, routine])).toEqual({
      ...routine,
      modelPinned: true,
    });
    expect(
      inboundRoutineModelPin([
        routine,
        { modelProvider: null, modelId: null, thinkingLevel: null },
      ]),
    ).toEqual({});
    expect(
      inboundRoutineModelPin([
        routine,
        { modelProvider: "other", modelId: "other-model", thinkingLevel: null },
      ]),
    ).toEqual({});
  });

  it("rejects a pinned model whose credential is missing or belongs to another free-form model", () => {
    expect(pinnedModelCredentialError(routine, null)).toBe("Connect that model provider first");
    expect(pinnedModelCredentialError(routine, { defaultModel: "other-model" })).toBe(
      "Unknown model for that provider",
    );
    expect(pinnedModelCredentialError(routine, { defaultModel: routine.modelId })).toBeUndefined();
    expect(
      pinnedModelCredentialError(
        { modelProvider: "xai", modelId: "grok-4.6", thinkingLevel: null },
        { defaultModel: "other-model" },
      ),
    ).toBeUndefined();
  });
});

describe("space catalog auth", () => {
  const scope = { userId: "user-1", spaceId: "space-1" };
  const preferredKey = "sk-test-preferred-key-12345678";
  // A subscription sign-in stored before sign-ins were removed.
  const storedSignIn = JSON.stringify({
    type: "oauth",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
  });
  const apiKey = "sk-test-api-key-12345678";
  const pinned = "gpt-5.4";
  const luna = "gpt-6-luna";

  function stamp(iso: string) {
    return new Date(iso);
  }

  function storedCredential(id: string, secretId: string, iso: string) {
    return {
      id,
      provider: "openai",
      secretId,
      updatedAt: stamp(iso),
      createdAt: stamp(iso),
    };
  }

  function storedPreference(input: {
    id: string;
    modelId: string | null;
    credentialId: string;
    iso: string;
  }) {
    return {
      id: input.id,
      modelId: input.modelId,
      thinkingLevel: null,
      updatedAt: stamp(input.iso),
      credentialId: input.credentialId,
    };
  }

  function authPrisma(options: {
    credentials: ReturnType<typeof storedCredential>[];
    preferences: ReturnType<typeof storedPreference>[];
    secrets: Array<{ id: string; ciphertext: string }>;
  }) {
    const credentialFindMany = vi.fn().mockResolvedValue(
      options.credentials.map((credential) => ({
        ...credential,
        userPreferences: options.preferences.filter((row) => row.credentialId === credential.id),
      })),
    );
    const secretFindFirst = vi.fn(
      async ({ where }: { where: { id: string } }) =>
        options.secrets.find((secret) => secret.id === where.id) ?? null,
    );
    const prisma = {
      userModelCredential: {
        findMany: credentialFindMany,
        findFirst: vi.fn().mockResolvedValue(null),
      },
      secret: { findFirst: secretFindFirst },
    } as unknown as PrismaClient;
    return { prisma, credentialFindMany, secretFindFirst };
  }

  it("uses the saved preference instead of a newer account credential", async () => {
    const { prisma, credentialFindMany } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-03-01T00:00:00.000Z"),
        storedCredential("cred-preferred", "secret-preferred", "2026-01-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-preferred",
          modelId: luna,
          credentialId: "cred-preferred",
          iso: "2026-01-02T00:00:00.000Z",
        }),
      ],
      secrets: [{ id: "secret-preferred", ciphertext: "cipher-preferred" }],
    });
    const load = vi.fn(async (ciphertext: string) =>
      ciphertext === "cipher-preferred" ? preferredKey : apiKey,
    );

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byProvider["openai"]).toBe("api_key");
    expect(auth.byProvider["openai"]).toBe("api_key");
    expect(credentialFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: scope.userId },
      }),
    );
    expect(load).not.toHaveBeenCalledWith("cipher-api", "secret-api");
  });

  it("ignores a preference whose connection disappeared during the catalog read", async () => {
    const { prisma, credentialFindMany } = authPrisma({
      credentials: [storedCredential("remaining", "remaining-secret", "2026-02-01T00:00:00Z")],
      preferences: [
        {
          id: "removed-preference",
          modelId: pinned,
          thinkingLevel: null,
          updatedAt: stamp("2026-03-01T00:00:00Z"),
          credentialId: "removed",
        },
      ],
      secrets: [{ id: "remaining-secret", ciphertext: "remaining-ciphertext" }],
    });

    const auth = await modelCredentialAuthKindsForSpace(
      prisma,
      { load: vi.fn().mockResolvedValue(apiKey) },
      scope,
    );

    expect(auth.byProvider["openai"]).toBe("api_key");
    expect(auth.byModel["openai"]?.[pinned]).toBeUndefined();
    expect(credentialFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ userPreferences: expect.anything() }),
      }),
    );
  });

  it("keeps a model's own connection when the provider default is another", async () => {
    const { prisma } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-02-01T00:00:00.000Z"),
        storedCredential("cred-preferred", "secret-preferred", "2026-03-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-preferred",
          modelId: luna,
          credentialId: "cred-preferred",
          iso: "2026-03-02T00:00:00.000Z",
        }),
        storedPreference({
          id: "pref-pinned",
          modelId: pinned,
          credentialId: "cred-api",
          iso: "2026-02-02T00:00:00.000Z",
        }),
      ],
      secrets: [
        { id: "secret-preferred", ciphertext: "cipher-preferred" },
        { id: "secret-api", ciphertext: "cipher-api" },
      ],
    });
    const load = vi.fn(async (_ciphertext: string, secretId: unknown) =>
      secretId === "secret-preferred" ? preferredKey : apiKey,
    );

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byModel["openai"]?.[pinned]).toBe("api_key");
    expect(auth.byProvider["openai"]).toBe("api_key");
    expect(auth.byModel["openai"]?.[pinned]).toBe("api_key");
    expect(auth.byProvider["openai"]).toBe("api_key");
  });

  it("does not replace an unreadable newest credential with an older API key", async () => {
    const { prisma, secretFindFirst } = authPrisma({
      credentials: [
        storedCredential("cred-older", "secret-api", "2026-01-01T00:00:00.000Z"),
        storedCredential("cred-newest", "secret-broken", "2026-03-01T00:00:00.000Z"),
      ],
      preferences: [],
      secrets: [
        { id: "secret-broken", ciphertext: "cipher-broken" },
        { id: "secret-api", ciphertext: "cipher-api" },
      ],
    });
    const load = vi.fn(async (ciphertext: string) => {
      if (ciphertext === "cipher-broken") throw new Error("unreadable");
      return apiKey;
    });

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(secretFindFirst).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: expect.objectContaining({ id: "secret-broken" }) }),
    );
    expect(auth.byProvider).toEqual({});
    expect(auth.byModel).toEqual({});
    expect(load).not.toHaveBeenCalledWith("cipher-api", "secret-api");
  });

  it("reads a model preference on a stored subscription sign-in as disconnected", async () => {
    const { prisma } = authPrisma({
      credentials: [
        storedCredential("cred-api", "secret-api", "2026-03-01T00:00:00.000Z"),
        storedCredential("cred-oauth", "secret-oauth", "2026-01-01T00:00:00.000Z"),
      ],
      preferences: [
        storedPreference({
          id: "pref-api",
          modelId: luna,
          credentialId: "cred-api",
          iso: "2026-03-02T00:00:00.000Z",
        }),
        storedPreference({
          id: "pref-pinned",
          modelId: pinned,
          credentialId: "cred-oauth",
          iso: "2026-02-02T00:00:00.000Z",
        }),
      ],
      secrets: [
        { id: "secret-api", ciphertext: "cipher-api" },
        { id: "secret-oauth", ciphertext: "cipher-oauth" },
      ],
    });
    const load = vi.fn(async (_ciphertext: string, secretId: unknown) =>
      secretId === "secret-oauth" ? storedSignIn : apiKey,
    );

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byModel["openai"]?.[pinned]).toBe("disconnected");
  });

  it("decrypts a provider credential once, not once per catalog model", async () => {
    const { prisma } = authPrisma({
      credentials: [
        {
          ...storedCredential("cred-or", "secret-or", "2026-03-01T00:00:00.000Z"),
          provider: "openrouter",
        },
      ],
      preferences: [],
      secrets: [{ id: "secret-or", ciphertext: "cipher-or" }],
    });
    const load = vi.fn(async () => apiKey);

    const auth = await modelCredentialAuthKindsForSpace(prisma, { load }, scope);

    expect(auth.byProvider.openrouter).toBe("api_key");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("default credential selection", () => {
  it("takes the first ready connection in the space's order", () => {
    expect(
      selectDefaultCredentialId({ orderedIds: ["older", "newer"], readyIds: ["older", "newer"] }),
    ).toBe("older");
    expect(selectDefaultCredentialId({ orderedIds: ["a", "b"], readyIds: ["b"] })).toBe("b");
    expect(selectDefaultCredentialId({ orderedIds: ["a"], readyIds: [] })).toBeUndefined();
  });
});

describe("stored model auth", () => {
  const userId = "user-1";

  it("reads a missing, broken or stored sign-in secret as unreadable, and a key as ready", async () => {
    const findFirst = vi.fn(async (args: { where: { id?: string } }) =>
      args.where.id === "secret-missing"
        ? null
        : { id: args.where.id, ciphertext: `cipher-${args.where.id}` },
    );
    const prisma = { secret: { findFirst } } as unknown as PrismaClient;
    const load = vi.fn(async (ciphertext: string) => {
      if (ciphertext === "cipher-secret-broken") throw new Error("unreadable");
      if (ciphertext === "cipher-secret-key") return "sk-test-api-key-12345678";
      return JSON.stringify({
        type: "oauth",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      });
    });

    for (const secretId of ["secret-missing", "secret-broken", "secret-oauth"])
      await expect(readStoredModelAuth(prisma, { load }, userId, secretId)).resolves.toEqual({
        status: "unreadable",
      });
    await expect(readStoredModelAuth(prisma, { load }, userId, "secret-key")).resolves.toEqual({
      status: "ready",
    });
  });
});

describe("connected model validation", () => {
  const actor: Pick<Actor, "userId" | "spaceId"> = {
    userId: "user-1",
    spaceId: "space-1",
  };
  const noStore = {
    load: async (): Promise<string> => {
      throw new Error("no secret expected");
    },
  };

  it("accepts catalog and typed models but rejects unusable ids", async () => {
    const catalogPrisma = {
      secret: { findFirst: async () => null },
      userModelPreference: { findFirst: async () => null },
      userModelCredential: {
        findMany: vi.fn(async () => []),
        findFirst: async () => credential("xai", null),
      },
    } as unknown as PrismaClient;
    await expect(
      validateConnectedModelChoice(catalogPrisma, noStore, actor, "xai", "grok-4.6"),
    ).resolves.toBeUndefined();
    // A typed id runs.
    await expect(
      validateConnectedModelChoice(catalogPrisma, noStore, actor, "xai", "grok-9-typed"),
    ).resolves.toBeUndefined();

    const disconnectedPrisma = {
      userModelPreference: { findFirst: async () => null },
      userModelCredential: { findMany: vi.fn(async () => []), findFirst: async () => null },
    } as unknown as PrismaClient;
    await expect(
      validateConnectedModelChoice(
        disconnectedPrisma,
        noStore,
        actor,
        "anthropic",
        "claude-opus-4-6",
      ),
    ).resolves.toBe("Connect that model provider first");

    await expect(
      validateConnectedModelChoice(catalogPrisma, noStore, actor, "xai", "null"),
    ).resolves.toBe("Unknown model for that provider");
    await expect(
      validateConnectedModelChoice(catalogPrisma, noStore, actor, "xai", "undefined"),
    ).resolves.toBe("Unknown model for that provider");
  });
});

describe("loadStoredModelSecret", () => {
  const prisma = {
    secret: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "missing" ? null : { id: where.id, ciphertext: `cipher-${where.id}` },
      ),
    },
  };
  const store = {
    load: vi.fn(async (ciphertext: string) => {
      if (ciphertext === "cipher-down") throw new SecretStoreUnavailableError();
      if (ciphertext === "cipher-corrupt") throw new Error("bad ciphertext");
      if (ciphertext === "cipher-legacy")
        return JSON.stringify({ kind: "api_key", key: "fake-key" });
      return "fake-plaintext";
    }),
  };
  const load = (secretId: string) =>
    loadStoredModelSecret(prisma as never, store, "user-1", secretId);

  it("reports missing, unreadable and loaded secrets with the ciphertext ref", async () => {
    await expect(load("missing")).resolves.toEqual({ status: "missing" });
    await expect(load("corrupt")).resolves.toEqual({
      status: "unreadable",
      ciphertext: "cipher-corrupt",
    });
    await expect(load("ok")).resolves.toEqual({
      status: "loaded",
      ciphertext: "cipher-ok",
      plaintext: "fake-plaintext",
    });
    await expect(load("legacy")).resolves.toEqual({
      status: "loaded",
      ciphertext: "cipher-legacy",
      plaintext: "fake-key",
    });
    expect(prisma.secret.findFirst).toHaveBeenCalledWith({
      where: { id: "ok", userId: "user-1", spaceId: null },
      select: { id: true, ciphertext: true },
    });
  });

  it("propagates a secret store outage", async () => {
    await expect(load("down")).rejects.toBeInstanceOf(SecretStoreUnavailableError);
  });
});

describe("bot model change validation", () => {
  const scope = { userId: "user-1", spaceId: "space-1" };
  const storedKey = "sk-test-api-key-12345678";

  function changeDeps(connected: Record<string, ReturnType<typeof credential>>) {
    const prisma = {
      // A saved model lives on the space preference, as the picker writes it.
      userModelPreference: {
        findFirst: async (args: { where: { credential?: { provider?: string } } }) => {
          const saved = connected[args.where.credential?.provider ?? ""];
          if (!saved?.defaultModel) return null;
          return {
            credential: saved,
            modelId: saved.defaultModel,
            thinkingLevel: null,
          };
        },
      },
      userModelCredential: {
        findFirst: async (args: { where: { provider?: string } }) =>
          connected[args.where.provider ?? ""] ?? null,
      },
      secret: {
        findFirst: async (args: { where: { id?: string } }) => ({
          id: args.where.id,
          ciphertext: `cipher-${args.where.id}`,
        }),
      },
    } as unknown as PrismaClient;
    return {
      prisma,
      secretStore: { load: async () => storedKey },
      defaultModel: async () => ({ provider: "xai", model: "grok-4.6" }),
    };
  }

  it("rejects a disconnected provider and takes a typed id", async () => {
    const deps = changeDeps({ xai: credential("xai", "saved-model") });
    await expect(
      validateBotModelChange(deps, { ...scope, provider: "anthropic", model: "claude-opus-4-6" }),
    ).resolves.toEqual({ ok: false, error: "Connect that model provider first" });
    await expect(
      validateBotModelChange(deps, { ...scope, provider: "xai", model: "grok-9-typed" }),
    ).resolves.toMatchObject({ ok: true, model: "grok-9-typed" });
    await expect(
      validateBotModelChange(deps, { ...scope, provider: "xai", model: "saved-model" }),
    ).resolves.toEqual({ ok: true, provider: "xai", model: "saved-model", thinkingLevel: null });
  });

  it("rejects a provider the deployment allowlist leaves out", async () => {
    const savedAllowlist = process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;
    process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = "openrouter";
    try {
      const deps = changeDeps({ anthropic: credential("anthropic", "claude-haiku-5-5") });
      await expect(
        validateBotModelChange(deps, {
          ...scope,
          provider: "anthropic",
          model: "claude-haiku-5-5",
        }),
      ).resolves.toEqual({
        ok: false,
        error: "This model provider is not allowed on this server.",
      });
    } finally {
      if (savedAllowlist === undefined) delete process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;
      else process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = savedAllowlist;
    }
  });

  it("rejects a thinking level Mastra does not list for the model", async () => {
    const deps = changeDeps({ xai: credential("xai", null) });
    const levels = getAvailableThinkingLevelsForModel(
      "xai/grok-4.6",
      getModelReasoningOptions("xai/grok-4.6"),
    );
    const refused = ThinkingLevelSchema.options.find((level) => !levels.includes(level))!;
    const error = `Thinking level must be one of: ${levels.join(", ")}`;
    await expect(
      validateBotModelChange(deps, {
        ...scope,
        provider: "xai",
        model: "grok-4.6",
        thinkingLevel: refused,
      }),
    ).resolves.toEqual({ ok: false, error });
    await expect(
      validateBotModelChange(deps, {
        ...scope,
        provider: "xai",
        model: "grok-4.6",
        thinkingLevel: "high",
      }),
    ).resolves.toEqual({ ok: true, provider: "xai", model: "grok-4.6", thinkingLevel: "high" });
  });

  it("skips model checks when the model is unchanged", async () => {
    const deps = changeDeps({});
    await expect(
      validateBotModelChange(deps, {
        ...scope,
        provider: "xai",
        model: "retired-model",
        current: { provider: "xai", model: "retired-model" },
      }),
    ).resolves.toEqual({ ok: true, provider: "xai", model: "retired-model", thinkingLevel: null });
  });

  it("clears the model", async () => {
    await expect(
      validateBotModelChange(changeDeps({}), { ...scope, provider: null, model: null }),
    ).resolves.toEqual({ ok: true, provider: null, model: null, thinkingLevel: null });
  });
});

describe("a bot's preferred connection", () => {
  const actor = { userId: "user-1", spaceId: "space-1" };
  const row = (id: string) => ({
    id,
    userId: actor.userId,
    provider: "anthropic",
    label: id,
    secretId: `secret-${id}`,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const prisma = {
    userModelPreference: { findMany: vi.fn(async () => []) },
    userModelCredential: {
      findMany: vi.fn(async () => [row("key")]),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        where.id === "sub" && where.userId === actor.userId
          ? { ...row("sub"), userPreferences: [] }
          : null,
      ),
    },
  } as unknown as PrismaClient;
  const store = { load: async (value: string) => value };

  it("runs on the member's own connection, and on their usual one when it is not theirs", async () => {
    const find = (preferredCredentialId: string) =>
      findConnectedModelCredential(prisma, store, actor, "anthropic", "claude-x", {
        preferredCredentialId,
      });
    expect((await find("sub"))?.id).toBe("sub");
    expect((await find("someone-elses"))?.id).toBe("key");
  });
});
