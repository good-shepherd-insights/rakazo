import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import { REPLY_QUOTE_MAX_LENGTH } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import type { RouterHandler } from "../router-test-support.js";
import { appHandler, createRouter, handle } from "../router-test-support.js";
import { createModelConnector } from "./model-credentials.js";

describe("model setup gate", () => {
  function modelGateDeps(options: {
    agentRuntime: string;
    maxUploadSizeBytes?: number;
    maxAttachmentsPerMessage?: number;
    deploymentModelConfigured?: boolean;
    deploymentModelHostCredentials?: boolean;
    deploymentModelCredentialCipher?: string;
    savedDeploymentModel?: boolean;
    /** A default an admin saved with its key. */
    adminDeploymentModel?: boolean;
  }) {
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "user@rakazo.test",
          name: "Test User",
          avatarStyle: "robot",
          secrets: [],
        }),
      },
      // A bot that follows the main model.
      bot: {
        findFirst: vi.fn().mockResolvedValue({ id: "bot-1", thread: { id: "thread-1" } }),
        findMany: vi
          .fn()
          .mockResolvedValue([{ modelProvider: null, modelId: null, thinkingLevel: null }]),
      },
      userModelPreference: { findFirst: vi.fn().mockResolvedValue(null) },
      deploymentSettings: {
        findUnique: vi.fn().mockResolvedValue(
          options.adminDeploymentModel
            ? {
                deploymentModelProvider: "anthropic",
                deploymentModelId: "claude-sonnet-5",
                deploymentModelCredentialCipher: "sealed-admin-key",
              }
            : options.deploymentModelCredentialCipher
              ? { deploymentModelCredentialCipher: options.deploymentModelCredentialCipher }
              : options.savedDeploymentModel
                ? { defaultModelProvider: "openrouter", defaultModelId: "saved-model" }
                : null,
        ),
      },
    } as unknown as PrismaClient;
    const deps = {
      prisma,
      env: {
        agentRuntime: options.agentRuntime,
        maxUploadSizeBytes: options.maxUploadSizeBytes,
        maxAttachmentsPerMessage: options.maxAttachmentsPerMessage,
        defaultProvider: "openrouter",
        defaultModel: "test-model",
        deploymentModelConfigured: options.deploymentModelConfigured,
        deploymentModelHostCredentials: options.deploymentModelHostCredentials,
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const actor = {
      spaceId: "workspace-1",
      userId: "user-1",
      email: "user@rakazo.test",
      isDeploymentOwner: true,
    } satisfies Actor;
    return { actor, handler: appHandler(deps) };
  }

  async function call(handler: RouterHandler, actor: Actor, path: string, body: unknown) {
    const response = await handle(
      handler,
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it.each([undefined, 8])(
    "advertises the effective attachment count (%s)",
    async (maxAttachmentsPerMessage) => {
      const { actor, handler } = modelGateDeps({
        agentRuntime: "scripted",
        maxAttachmentsPerMessage,
      });
      const response = await call(handler, actor, "me", null);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        json: { maxAttachmentsPerMessage: maxAttachmentsPerMessage ?? 4 },
      });
    },
  );

  it.each([undefined, 25 * 1024 * 1024])(
    "advertises the effective upload limit in me (%s)",
    async (maxUploadSizeBytes) => {
      const { actor, handler } = modelGateDeps({ agentRuntime: "scripted", maxUploadSizeBytes });
      const response = await call(handler, actor, "me", null);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        json: { maxUploadSizeBytes: maxUploadSizeBytes ?? 10 * 1024 * 1024 },
      });
    },
  );

  it("refuses to start a run when no model is configured", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "mastra" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: "Connect a model to start a run.",
      }),
    });
  });

  it("does not require a model credential for the scripted test runtime", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: false }),
    });
  });

  it("accepts a configured deployment model as model configuration", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "mastra",
      deploymentModelConfigured: true,
    });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: false }),
    });
  });

  it.each([false, true])(
    "shows a saved deployment model only while the deployment can run it (%s)",
    async (deploymentModelConfigured) => {
      const { actor, handler } = modelGateDeps({
        agentRuntime: "mastra",
        deploymentModelConfigured,
        savedDeploymentModel: true,
      });
      const role = await call(handler, actor, "models/role", { role: "main", scope: "account" });
      expect(role.status).toBe(200);
      await expect(role.json()).resolves.toMatchObject({
        json: {
          deploymentPrimary: deploymentModelConfigured
            ? { provider: "openrouter", modelId: "saved-model" }
            : null,
        },
      });
    },
  );

  it("names the provider the deployment default runs on with host credentials", async () => {
    const hostCredentials = modelGateDeps({
      agentRuntime: "mastra",
      deploymentModelConfigured: true,
      deploymentModelHostCredentials: true,
    });
    const keyed = modelGateDeps({ agentRuntime: "mastra", deploymentModelConfigured: true });

    const withHost = await call(hostCredentials.handler, hostCredentials.actor, "me", null);
    const withKey = await call(keyed.handler, keyed.actor, "me", null);

    await expect(withHost.json()).resolves.toEqual({
      json: expect.objectContaining({
        hostCredentialProvider: "openrouter",
        hostCredentialSource: "host",
      }),
    });
    await expect(withKey.json()).resolves.toEqual({
      json: expect.objectContaining({ hostCredentialProvider: null, hostCredentialSource: null }),
    });
  });

  it("runs members without a model on the one an admin set, without an environment model", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "mastra",
      adminDeploymentModel: true,
    });

    const me = await call(handler, actor, "me", null);
    await expect(me.json()).resolves.toEqual({
      json: expect.objectContaining({
        needsModel: false,
        defaultProvider: "anthropic",
        defaultModel: "claude-sonnet-5",
      }),
    });
    const role = await call(handler, actor, "models/role", { role: "main", scope: "account" });
    await expect(role.json()).resolves.toMatchObject({
      json: { deploymentPrimary: { provider: "anthropic", modelId: "claude-sonnet-5" } },
    });
  });

  it("does not accept a stored deployment cipher the executor cannot use", async () => {
    const { actor, handler } = modelGateDeps({
      agentRuntime: "mastra",
      deploymentModelCredentialCipher: "legacy-ciphertext",
    });

    const response = await call(handler, actor, "me", null);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ needsModel: true }),
    });
  });

  it("rejects a reply quote without a reply target", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
      replyQuote: "just this span",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        data: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
        }),
      }),
    });
  });

  it("rejects an over-length reply quote", async () => {
    const { actor, handler } = modelGateDeps({ agentRuntime: "scripted" });

    const response = await call(handler, actor, "threads/send", {
      botId: "bot-1",
      text: "hello",
      replyToMessageId: "parent-1",
      replyQuote: "x".repeat(REPLY_QUOTE_MAX_LENGTH + 1),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        data: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: ["replyQuote"] })]),
        }),
      }),
    });
  });
});

describe("model connection saves", () => {
  const actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;

  it.each(["key", "connection"])(
    "rejects a connection save when its source %s changes before commit",
    async (change) => {
      let secretId = "secret-original";
      let ciphertext = "sealed-original";
      const connection = () => ({ id: "connection-1", provider: "zai", secretId });
      const readSecret = vi.fn(async () => ({ ciphertext }));
      const create = vi.fn();
      const tx = {
        userModelCredential: { findFirst: vi.fn(async () => connection()) },
        secret: { findFirst: readSecret, create },
      };
      const deps = {
        prisma: {
          userModelCredential: { findFirst: vi.fn(async () => connection()) },
          secret: { findFirst: readSecret },
          $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        },
        secrets: {
          load: vi.fn(async () => "fake-original-key"),
          put: vi.fn(async () => {
            if (change === "key") ciphertext = "sealed-new-key";
            else secretId = "secret-new-connection";
            return { id: "secret-prepared", ciphertext: "sealed-stale-replacement" };
          }),
        },
        env: { defaultModel: "model-fixture" },
      } as unknown as RouterDeps;
      const connector = createModelConnector(deps);
      await expect(
        connector.connectModelCredential(
          actor,
          { provider: "zai", credentialId: "connection-1", modelId: "model-fixture" },
          undefined,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(create).not.toHaveBeenCalled();
    },
  );
});

describe("model set default auth", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const apiKey = "sk-test-api-key-12345678";

  async function call(handler: RouterHandler, path: string, body: unknown) {
    const response = await handle(
      handler,
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  it("keeps the effort the main list has for the model on the chosen connection", async () => {
    const at = new Date("2026-01-01T00:00:00.000Z");
    const connection = (id: string) => ({
      id,
      userId: actor.userId,
      provider: "openai-codex",
      label: id,
      secretId: `secret-${id}`,
      createdAt: at,
      updatedAt: at,
    });
    const [work, personal] = [connection("cred-work"), connection("cred-personal")];
    const tx = {
      userModelCredential: { findMany: vi.fn().mockResolvedValue([work, personal]) },
      userModelPreference: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "pref-personal", modelId: luna, updatedAt: at, credential: personal },
          ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert: vi.fn(async () => ({ id: "pref-personal" })),
      },
      secret: {
        findFirst: vi.fn(async (args: { where: { id?: string } }) =>
          args.where.id ? { id: args.where.id, ciphertext: `cipher-${args.where.id}` } : null,
        ),
      },
    };
    const prisma = {
      ...tx,
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    const handler = new RPCHandler(
      createRouter({
        prisma,
        secrets: { load: vi.fn(() => apiKey) },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps),
    );
    const roles = (
      prisma as unknown as {
        userModelRoleChoice: {
          createMany: (args: { data: unknown[] }) => Promise<unknown>;
          findMany: (args: { where: Record<string, string> }) => Promise<unknown[]>;
        };
      }
    ).userModelRoleChoice;
    const row = (position: number, credentialId: string, thinkingLevel: string) => ({
      userId: actor.userId,
      spaceId: actor.spaceId,
      role: "main",
      position,
      provider: "openai-codex",
      modelId: luna,
      thinkingLevel,
      credentialId,
    });
    // The same model runs first on another connection with a different effort.
    await roles.createMany({ data: [row(0, work.id, "low"), row(1, personal.id, "high")] });

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: luna,
    });

    expect(response.status).toBe(200);
    const main = await roles.findMany({
      where: { userId: actor.userId, spaceId: actor.spaceId, role: "main" },
    });
    expect(main[0]).toMatchObject({ credentialId: personal.id, thinkingLevel: "high" });
  });

  it("keeps the working space credential when the other Codex secret cannot be read", async () => {
    const older = new Date("2026-01-01T00:00:00.000Z");
    const newer = new Date("2026-02-01T00:00:00.000Z");
    const apiCredential = {
      id: "cred-api",
      userId: actor.userId,
      provider: "openai-codex",
      label: "API key",
      secretId: "secret-api",
      createdAt: older,
      updatedAt: older,
    };
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: newer,
      updatedAt: newer,
    };
    const upsert = vi.fn(async () => ({ id: "pref-luna" }));
    const tx = {
      userModelCredential: {
        findMany: vi.fn().mockResolvedValue([oauthCredential, apiCredential]),
      },
      userModelPreference: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pref-spark",
            modelId: spark,
            updatedAt: older,
            credential: apiCredential,
          },
        ]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert,
      },
      secret: {
        findFirst: vi.fn(async (args: { where: { id?: string } }) => {
          if (args.where.id === "secret-api") return { id: "secret-api", ciphertext: "cipher-api" };
          if (args.where.id === "secret-oauth") {
            return { id: "secret-oauth", ciphertext: "cipher-oauth" };
          }
          return null;
        }),
      },
    };
    const load = vi.fn((ciphertext: string) => {
      if (ciphertext === "cipher-oauth") throw new Error("unreadable");
      return apiKey;
    });
    const handler = new RPCHandler(
      createRouter({
        prisma: {
          ...tx,
          $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
        },
        secrets: { load },
        env: {
          defaultProvider: "fake",
          defaultModel: "fake-model",
          webOrigin: "http://127.0.0.1:5173",
          screenProxySecret: "fake-test-secret",
          sandboxProvider: "fake",
        },
      } as unknown as RouterDeps),
    );

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: luna,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_credentialId: {
            userId: actor.userId,
            credentialId: "cred-api",
          },
        },
        update: { modelId: luna, thinkingLevel: null },
      }),
    );
  });
});

describe("bot model auth on save", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const apiKey = "sk-test-api-key-12345678";

  async function call(handler: RouterHandler, path: string, body: unknown) {
    const response = await handle(
      handler,
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return response;
  }

  function storedBot(modelId: string) {
    const now = new Date("2026-01-01T00:00:00.000Z");
    return {
      id: "bot-1",
      spaceId: actor.spaceId,
      userId: actor.userId,
      name: "Ada",
      title: "",
      description: "",
      instructions: "",
      color: "ink",
      notifyOnFinish: true,
      pinned: false,
      position: 0,
      sectionId: null,
      archivedAt: null,
      parentBotId: null,
      memoryScope: null,
      createdAt: now,
      updatedAt: now,
      voiceId: null,
      autoSpeak: false,
      modelProvider: "openai-codex",
      modelId,
      thinkingLevel: null,
      teamChatAmbientEnabled: false,
      teamChatRules: "",
      webhookSecretId: null,
      spawnKey: null,
      thread: { id: "thread-1", reads: [], messages: [], runs: [] },
      computer: null,
      runs: [],
    };
  }

  function credentialRow(id: string, secretId: string) {
    return {
      id,
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
  }

  function saveDeps(options: {
    modelId: string;
    preferences: (args: { where: { modelId?: string; credential?: { provider?: string } } }) => {
      credential: ReturnType<typeof credentialRow>;
      modelId: string;
    } | null;
  }) {
    const bot = storedBot(options.modelId);
    const preferenceFindFirst = vi.fn(options.preferences);
    const secretFindFirst = vi.fn(async (args: { where: { id?: string } }) => {
      if (args.where.id === "secret-api") {
        return { id: "secret-api", ciphertext: "cipher-api" };
      }
      if (args.where.id === "secret-oauth") {
        return { id: "secret-oauth", ciphertext: "cipher-oauth" };
      }
      return null;
    });
    const botUpdate = vi.fn(async () => ({
      id: bot.id,
      name: "Ada renamed",
      title: bot.title,
      description: bot.description,
    }));
    const tx = {
      $queryRaw: vi.fn(async () => []),
      bot: { update: botUpdate },
      thread: { update: vi.fn(async () => ({ nextEventSeq: 2 })) },
      event: { create: vi.fn(async () => ({ seq: 1 })) },
    };
    const prisma = {
      $queryRaw: vi.fn(async () => []),
      bot: {
        findFirst: vi.fn(async () => bot),
        findUnique: vi.fn(async () => bot),
        findMany: vi.fn(async () => [{ ...bot, name: "Ada renamed" }]),
        update: botUpdate,
      },
      userModelPreference: { findFirst: preferenceFindFirst },
      userModelCredential: { findFirst: vi.fn(async () => null) },
      secret: { findFirst: secretFindFirst },
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    const deps = {
      prisma,
      secrets: {
        load: () => apiKey,
      },
      events: { notify: vi.fn().mockResolvedValue(undefined) },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;
    return {
      preferenceFindFirst,
      secretFindFirst,
      botUpdate,
      handler: appHandler(deps),
    };
  }

  it("persists the daily check-in preference through the bot update route", async () => {
    const { botUpdate, handler } = saveDeps({ modelId: spark, preferences: () => null });
    const response = await call(handler, "bots/update", { botId: "bot-1", dailyCheckIns: false });
    expect(response.status).toBe(200);
    expect(botUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ dailyCheckIns: false }) }),
    );
  });

  it("saves a rename while resending an existing Spark override", async () => {
    const { preferenceFindFirst, secretFindFirst, botUpdate, handler } = saveDeps({
      modelId: spark,
      preferences: () => null,
    });

    const response = await call(handler, "bots/update", {
      botId: "bot-1",
      name: "Ada renamed",
      modelProvider: "openai-codex",
      modelId: spark,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ id: "bot-1", name: "Ada renamed", modelId: spark }),
    });
    expect(preferenceFindFirst).not.toHaveBeenCalled();
    expect(secretFindFirst).not.toHaveBeenCalled();
    expect(botUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: "Ada renamed", modelId: spark }),
      }),
    );
  });

  it("refuses running the bot's model on a connection the member does not have", async () => {
    const { botUpdate, handler } = saveDeps({ modelId: luna, preferences: () => null });

    const response = await call(handler, "bots/update", {
      botId: "bot-1",
      modelProvider: "openai-codex",
      modelId: luna,
      modelCredentialId: "someone-elses",
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({ message: "Connect that model provider first" }),
    });
    expect(botUpdate).not.toHaveBeenCalled();
  });

  it("undoes a chat-made settings change only while it still holds", async () => {
    const { botUpdate, handler } = saveDeps({ modelId: luna, preferences: () => null });
    const undo = { botId: "bot-1", autoSpeak: false, expectedSettings: { autoSpeak: true } };

    expect((await call(handler, "bots/update", undo)).status).toBe(200);
    expect(botUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "bot-1", autoSpeak: true },
        data: expect.objectContaining({ autoSpeak: false }),
      }),
    );

    botUpdate.mockRejectedValueOnce(Object.assign(new Error("No record"), { code: "P2025" }));
    const changed = await call(handler, "bots/update", undo);
    expect(changed.status).toBe(409);
    await expect(changed.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "CONFLICT",
        message: "Settings changed; review the current settings first.",
      }),
    });
  });
});
