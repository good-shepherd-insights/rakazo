import { RPCHandler } from "@orpc/server/fetch";
import { defaultCatalogModelId } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { MODEL_KEY_FORMAT_ERROR } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import type { RouterHandler } from "../router-test-support.js";
import {
  appHandler,
  createRouter,
  handle,
  mainRole,
  withModelRoles,
} from "../router-test-support.js";

describe("model credential persistence", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  function persistDeps(options?: {
    envDefaultModel?: string;
    deploymentModelConfigured?: boolean;
  }) {
    const upsert = vi.fn(async (_args: unknown) => ({ id: "preference" }));
    const publishSpaceChange = vi.fn(async () => undefined);
    // Connect loads any previous credential on the root client before the write transaction.
    const userModelCredential = {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(async ({ data }: { data: { provider: string } }) => ({
        id: "cred-1",
        userId: actor.userId,
        provider: data.provider,
        label: data.provider,
        secretId: "secret-1",
        supportsImages: false,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })),
    };
    const userModelPreference = {
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert,
    };
    const tx = {
      userModelCredential,
      secret: { create: vi.fn().mockResolvedValue({}) },
      userModelPreference,
    };
    const deps = {
      prisma: {
        userModelCredential,
        userModelPreference,
        deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
        $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
      },
      secrets: {
        put: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "cipher" }),
      },
      events: { publishSpaceChange },
      env: {
        defaultProvider: "openrouter",
        defaultModel: options?.envDefaultModel ?? "openai/gpt-5.6-luna",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "mastra",
        deploymentModelConfigured: options?.deploymentModelConfigured ?? false,
      },
    } as unknown as RouterDeps;
    return { upsert, publishSpaceChange, deps, handler: appHandler(deps) };
  }

  async function call(
    handler: RouterHandler,
    path: string,
    body: unknown,
    as: Actor = actor,
  ): Promise<Response> {
    const response = await handle(
      handler,
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor: as } },
    );
    return response;
  }

  it("updates a saved legacy Azure credential when replacing its key", async () => {
    const { deps, handler } = persistDeps();
    const existing = {
      id: "cred-azure",
      userId: actor.userId,
      provider: "azure-openai-responses",
      label: "Azure",
      secretId: "old-secret",
    };
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...existing,
      ...data,
    }));
    const findFirst = vi.fn(
      async ({ where }: { where: { provider: string | { in: string[] } } }) => {
        const provider = where.provider;
        return provider === existing.provider ||
          (typeof provider !== "string" && provider.in.includes(existing.provider))
          ? existing
          : null;
      },
    );
    Object.assign(deps.prisma.userModelCredential, {
      findFirst,
      update,
      count: vi.fn().mockResolvedValue(0),
    });
    // The fixture shares this client with the write transaction.
    const transaction = deps.prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    transaction.mockImplementation(async (fn) =>
      fn(
        withModelRoles({
          userModelCredential: deps.prisma.userModelCredential,
          userVoiceCredential: { count: vi.fn().mockResolvedValue(0) },
          userModelPreference: deps.prisma.userModelPreference,
          secret: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockResolvedValue({ id: "new-secret" }),
            deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
        }),
      ),
    );
    Object.assign(deps.prisma, {
      secret: { findFirst: vi.fn().mockResolvedValue(null) },
    });

    const response = await call(handler, "models/connect", {
      provider: "azure",
      apiKey: "fake-replacement-key",
      modelId: "gpt-4o",
    });

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: { id: existing.id },
      // An older app's connect replaces the provider's connection and keeps its name.
      data: { secretId: "new-secret" },
    });
    expect(deps.prisma.userModelCredential.create).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      json: { id: existing.id, provider: "azure" },
    });
  });

  it("keeps another connection as the space default when makeDefault is false", async () => {
    const { upsert, deps, handler } = persistDeps();
    const preferences = deps.prisma.userModelPreference as unknown as {
      findFirst: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
    // Another connection runs the main model.
    await (
      deps.prisma.userModelRoleChoice as unknown as {
        createMany: (args: { data: unknown[] }) => Promise<unknown>;
      }
    ).createMany({
      data: [mainRole({ userId: actor.userId }, "other-provider", "other-model")],
    });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "fallback-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(preferences.updateMany).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: { modelId: "fallback-model", thinkingLevel: null },
      }),
    );
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: false } });
  });

  it("keeps a working deployment model when a fallback connection is added", async () => {
    const { upsert, handler } = persistDeps({ deploymentModelConfigured: true });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "fallback-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ modelId: "fallback-model" }) }),
    );
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: false } });
  });

  it("leaves the main model's choice alone when its own connection is saved for another role", async () => {
    const { upsert, handler } = persistDeps({ deploymentModelConfigured: true });
    // This connection already runs chat.
    const chat = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "chat-model",
      makeDefault: true,
    });
    expect(chat.status).toBe(200);
    upsert.mockClear();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "approval-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(upsert).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: true } });
  });

  it("changes no model role for a first connection when makeDefault is false", async () => {
    const { upsert, deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "only-model",
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ modelId: "only-model" }) }),
    );
    const roles = deps.prisma.userModelRoleChoice as unknown as {
      createMany: ReturnType<typeof vi.fn>;
    };
    expect(roles.createMany).not.toHaveBeenCalled();
  });

  it("still makes a first connection the main model when makeDefault is omitted", async () => {
    const { deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "only-model",
    });

    expect(response.status).toBe(200);
    const roles = deps.prisma.userModelRoleChoice as unknown as {
      createMany: ReturnType<typeof vi.fn>;
    };
    expect(roles.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ role: "main", modelId: "only-model" })],
    });
  });

  it("makes the connection's model the main model when asked, through the role table", async () => {
    const { upsert, deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: "only-model",
      makeDefault: true,
    });

    expect(response.status).toBe(200);
    const roles = deps.prisma.userModelRoleChoice as unknown as {
      createMany: ReturnType<typeof vi.fn>;
    };
    expect(roles.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          role: "main",
          position: 0,
          provider: "test-provider",
          modelId: "only-model",
        }),
      ],
    });
    // The connection's own model is the one it connected with.
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { modelId: "only-model", thinkingLevel: null } }),
    );
    await expect(response.json()).resolves.toMatchObject({ json: { isDefault: true } });
  });

  it("does not persist a missing model id as the string null", async () => {
    const { upsert, handler } = persistDeps({ envDefaultModel: "null" });

    const response = await call(handler, "models/connect", {
      provider: "test-provider",
      apiKey: "sk-test-key-123",
      modelId: undefined,
    });
    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ modelId: null }),
        update: expect.objectContaining({ modelId: null }),
      }),
    );
  });

  it("does not signal other clients if saving the API key fails", async () => {
    const { deps, handler, publishSpaceChange } = persistDeps();
    vi.mocked(deps.prisma.$transaction).mockRejectedValue(new Error("fixture save failed"));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ data: {} })),
    );
    try {
      const response = await call(handler, "models/connect", {
        provider: "google",
        apiKey: "fixture-key",
      });
      expect(response.status).toBe(500);
      expect(deps.prisma.$transaction).toHaveBeenCalledOnce();
      expect(publishSpaceChange).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns the saved API connection even if its refresh signal fails", async () => {
    const { handler, publishSpaceChange } = persistDeps();
    publishSpaceChange.mockRejectedValue(new Error("fixture signal failed"));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ data: {} })),
    );
    try {
      const response = await call(handler, "models/connect", {
        provider: "google",
        apiKey: "fixture-key",
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ json: { id: "cred-1" } });
      expect(publishSpaceChange).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("still accepts an API key for other providers", async () => {
    const { deps, handler } = persistDeps();

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
    });

    expect(response.status).toBe(200);
    expect(deps.secrets.put).toHaveBeenCalledWith(
      "sk-test-key-123",
      expect.objectContaining({ spaceId: actor.spaceId }),
    );
  });

  it("checks the chosen model with the new key before saving it", async () => {
    const { deps, handler } = persistDeps();
    const check = vi.fn(async () => {
      throw new Error("Your model provider denied access to this model.");
    });
    Object.assign(deps, { modelConnectionCheck: check });

    const response = await call(handler, "models/connect", {
      provider: "groq",
      apiKey: "fixture-groq-key",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      json: { code: "BAD_REQUEST", message: "Your model provider denied access to this model." },
    });
    // No model chosen: the provider's first model in Mastra's registry is the one checked.
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "groq",
        id: defaultCatalogModelId("groq"),
        apiKey: "fixture-groq-key",
      }),
      expect.any(Object),
    );
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("refuses a pasted key that is not a header-safe token before checking it", async () => {
    const { deps, handler } = persistDeps();
    const check = vi.fn(async () => undefined);
    Object.assign(deps, { modelConnectionCheck: check });

    const response = await call(handler, "models/connect", {
      provider: "deepseek",
      apiKey: "sk-fixture-你好-key",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      json: { message: MODEL_KEY_FORMAT_ERROR },
    });
    expect(check).not.toHaveBeenCalled();
    expect(deps.secrets.put).not.toHaveBeenCalled();
  });

  it("adds another connection when the save names none, numbering its name", async () => {
    const { deps, handler } = persistDeps();
    const existing = {
      id: "cred-personal",
      userId: actor.userId,
      provider: "anthropic",
      label: "Anthropic",
      secretId: "secret-personal",
    };
    const credentials = deps.prisma.userModelCredential as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    credentials.findFirst!.mockResolvedValue(existing);
    credentials.findMany!.mockResolvedValue([{ label: "Anthropic" }]);
    credentials.update = vi.fn();

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
      label: "Anthropic",
      credentialId: null,
      makeDefault: false,
    });

    expect(response.status).toBe(200);
    expect(credentials.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ provider: "anthropic", label: "Anthropic 2" }),
    });
    expect(credentials.update).not.toHaveBeenCalled();
  });

  it("replaces only the connection a save names", async () => {
    const { deps, handler } = persistDeps();
    const work = {
      id: "cred-work",
      userId: actor.userId,
      provider: "anthropic",
      label: "Work",
      secretId: "secret-work",
    };
    const credentials = deps.prisma.userModelCredential as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    credentials.findFirst!.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id === work.id ? work : null,
    );
    credentials.update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...work,
      ...data,
    }));
    credentials.count = vi.fn().mockResolvedValue(0);
    Object.assign(deps.prisma, { secret: { findFirst: vi.fn().mockResolvedValue(null) } });
    const transaction = deps.prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    transaction.mockImplementation(async (fn) =>
      fn(
        withModelRoles({
          userModelCredential: credentials,
          userVoiceCredential: { count: vi.fn().mockResolvedValue(0) },
          userModelPreference: deps.prisma.userModelPreference,
          secret: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockResolvedValue({ id: "new-secret" }),
            deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
        }),
      ),
    );

    const response = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
      credentialId: work.id,
      makeDefault: false,
    });
    expect(response.status).toBe(200);
    expect(credentials.update).toHaveBeenCalledWith({
      where: { id: work.id },
      data: { secretId: "new-secret" },
    });
    expect(credentials.create).not.toHaveBeenCalled();

    const missing = await call(handler, "models/connect", {
      provider: "anthropic",
      apiKey: "sk-test-key-123",
      credentialId: "cred-removed",
    });
    expect(missing.status).toBe(404);
  });
});

describe("model disconnect", () => {
  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const connection = (id: string) => ({
    id,
    userId: actor.userId,
    provider: "openai-codex",
    label: id,
    secretId: `${id}-secret`,
  });

  function disconnectDeps() {
    const connections = [connection("personal"), connection("work")];
    const tx = {
      $queryRaw: vi.fn(async () => [{ bypass: null }]),
      userModelRoleChoice: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      spaceModelRoleChoice: { deleteMany: vi.fn(async () => ({ count: 1 })) },
      userModelCredential: {
        findMany: vi.fn(async () => connections),
        deleteMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      userVoiceCredential: { count: vi.fn(async () => 0) },
      secret: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    };
    const deps = {
      prisma: { $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "mastra",
      },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    const call = async (body: unknown) =>
      handle(
        handler,
        new Request("http://127.0.0.1/rpc/models/disconnect", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: body }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
    return { tx, call };
  }

  it("removes one connection and its rows, keeping the other account's", async () => {
    const { tx, call } = disconnectDeps();
    const response = await call({ provider: "openai-codex", credentialId: "work" });
    expect(response.status).toBe(200);
    const workRows = {
      where: {
        userId: actor.userId,
        provider: "openai-codex",
        OR: [{ credentialId: { in: ["work"] } }],
      },
    };
    // The account's models and every Space's own lose the connection.
    expect(tx.userModelRoleChoice.deleteMany).toHaveBeenCalledWith(workRows);
    expect(tx.spaceModelRoleChoice.deleteMany).toHaveBeenCalledWith(workRows);
    expect(tx.userModelCredential.deleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, id: { in: ["work"] } },
    });
    expect(tx.secret.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "work-secret" },
    });
  });

  it("removes every connection of the provider for an app that names none", async () => {
    const { tx, call } = disconnectDeps();
    expect((await call({ provider: "openai-codex" })).status).toBe(200);
    const providerRows = {
      where: {
        userId: actor.userId,
        provider: "openai-codex",
        OR: [{ credentialId: { in: ["personal", "work"] } }, { credentialId: null }],
      },
    };
    expect(tx.userModelRoleChoice.deleteMany).toHaveBeenCalledWith(providerRows);
    expect(tx.spaceModelRoleChoice.deleteMany).toHaveBeenCalledWith(providerRows);
    expect(tx.userModelCredential.deleteMany).toHaveBeenCalledWith({
      where: { userId: actor.userId, id: { in: ["personal", "work"] } },
    });
  });
});
