import { RPCHandler } from "@orpc/server/fetch";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import type { RouterHandler } from "../router-test-support.js";
import { appHandler, createRouter, handle } from "../router-test-support.js";

describe("codex catalog auth", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  // The model Rakazo preselects for a new Codex connection, which Codex lists without Mastra.
  const sol = "gpt-6.1-sol";
  const oauth = JSON.stringify({
    type: "oauth",
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 60_000,
  });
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

  function catalogDeps() {
    const load = vi.fn((ciphertext: string) => (ciphertext === "cipher-oauth" ? oauth : apiKey));
    const prisma = {
      userModelCredential: {
        findMany: vi.fn().mockResolvedValue([
          { provider: "openai-codex", secretId: "secret-api", userPreferences: [] },
          {
            provider: "openai-codex",
            secretId: "secret-oauth",
            userPreferences: [{ modelId: null, thinkingLevel: null, updatedAt: new Date(0) }],
          },
        ]),
      },
      secret: {
        findMany: vi.fn().mockResolvedValue([{ id: "secret-oauth", ciphertext: "cipher-oauth" }]),
        findFirst: vi.fn(async () => ({ id: "secret-oauth", ciphertext: "cipher-oauth" })),
      },
    };
    // The account's own list is unreadable here; the catalog answers.
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const deps = {
      prisma,
      secrets: { load },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
      },
    } as unknown as RouterDeps;
    return { load, prisma, handler: new RPCHandler(createRouter(deps)) };
  }

  it("hides Codex Spark for the preferred ChatGPT credential when a newer key exists", async () => {
    const { load, prisma, handler } = catalogDeps();

    const response = await call(handler, "models/list", null);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      json: Array<{ provider: string; id: string }>;
    };
    expect(body.json.some((entry) => entry.provider === "openai-codex" && entry.id === spark)).toBe(
      false,
    );
    expect(body.json.some((entry) => entry.provider === "openai-codex" && entry.id === sol)).toBe(
      true,
    );
    expect(prisma.userModelCredential.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.userId },
      }),
    );
    expect(load).toHaveBeenCalledWith("cipher-oauth", "secret-oauth");
    expect(load).not.toHaveBeenCalledWith("cipher-api", "secret-api");
  });
});

describe("codex live catalog", () => {
  const actor = {
    spaceId: "workspace-1",
    userId: "user-1",
    email: "user@rakazo.test",
    isDeploymentOwner: true,
  } satisfies Actor;
  const spark = "gpt-5.3-codex-spark";
  const luna = "gpt-6-luna";
  const sol = "gpt-6.1-sol";
  const env = {
    defaultProvider: "fake",
    defaultModel: "fake-model",
    webOrigin: "http://127.0.0.1:5173",
    screenProxySecret: "fake-test-secret",
    sandboxProvider: "fake",
  };
  const oauth = (accountId?: string, expires = Date.now() + 60_000) =>
    JSON.stringify({
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires,
      ...(accountId ? { accountId } : {}),
    });
  const apiKey = "sk-test-api-key-12345678";
  // Each case stores its own sealed value, so no case answers from another's kept list.
  let sealed = 0;
  const cipher = (name: string) => `${name}-${++sealed}`;

  /** The Codex backend: each account lists the models given for it. */
  function codexBackend(byAccount: Record<string, string[] | "down">) {
    const read = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const account = request.headers.get("chatgpt-account-id") ?? "";
      const listed = byAccount[account];
      if (!listed || listed === "down") return new Response("", { status: 503 });
      const models = listed.map((slug) => ({ slug, visibility: "list", supported_in_api: true }));
      return Response.json({ models });
    });
    vi.stubGlobal("fetch", read);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    return read;
  }

  async function call(handler: RouterHandler, path: string, body: unknown) {
    return handle(
      handler,
      new Request(`http://127.0.0.1/rpc/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: body }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
  }

  async function listIds(handler: RouterHandler): Promise<string[]> {
    const response = await call(handler, "models/list", null);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { json: Array<{ provider: string; id: string }> };
    return body.json.filter((entry) => entry.provider === "openai-codex").map((entry) => entry.id);
  }

  function catalogDeps(opts: { plaintext?: string; apiKeyOnly?: boolean; disconnected?: boolean }) {
    const oauthCipher = cipher("cipher-oauth");
    const plaintext = opts.plaintext ?? oauth("acct-live-test");
    const load = vi.fn((ciphertext: string) => (ciphertext === oauthCipher ? plaintext : apiKey));
    const secretId = opts.apiKeyOnly ? "secret-api" : "secret-oauth";
    const rows = opts.disconnected
      ? []
      : [{ id: "credential", provider: "openai-codex", secretId, userPreferences: [] }];
    const ciphertext = opts.apiKeyOnly ? "cipher-api" : oauthCipher;
    const prisma = {
      userModelCredential: { findMany: vi.fn().mockResolvedValue(rows) },
      userModelPreference: { findMany: vi.fn().mockResolvedValue([]) },
      secret: {
        findMany: vi.fn().mockResolvedValue([{ id: secretId, ciphertext }]),
        findFirst: vi.fn(async () => ({ id: secretId, ciphertext })),
      },
    };
    return new RPCHandler(
      createRouter({ prisma, secrets: { load }, env } as unknown as RouterDeps),
    );
  }

  it("unlocks Spark and bounds the codex list to the live account catalog", async () => {
    const read = codexBackend({ "acct-live-test": [spark, luna] });

    const ids = await listIds(catalogDeps({}));

    expect(ids).toEqual(expect.arrayContaining([spark, luna]));
    expect(ids).not.toContain(sol);
    expect(read).toHaveBeenCalled();
  });

  it("keeps the catalog's Codex models when the live read fails", async () => {
    codexBackend({ "acct-live-test": "down" });

    const ids = await listIds(catalogDeps({}));

    expect(ids).not.toContain(spark);
    expect(ids).toContain(sol);
  });

  it("ignores a live catalog that lists no chat model", async () => {
    codexBackend({ "acct-live-test": ["gpt-image-2", "text-embedding-3-large"] });

    const ids = await listIds(catalogDeps({}));

    expect(ids).toContain(sol);
    expect(ids).not.toContain("gpt-image-2");
  });

  it("never reads the catalog for an API-key credential", async () => {
    const read = codexBackend({ "acct-live-test": [spark] });

    const ids = await listIds(catalogDeps({ apiKeyOnly: true }));

    expect(ids).not.toContain(spark);
    expect(ids).toContain(sol);
    expect(read).not.toHaveBeenCalled();
  });

  it("never reads the catalog when no credential exists", async () => {
    const read = codexBackend({ "acct-live-test": [spark] });

    const ids = await listIds(catalogDeps({ disconnected: true }));

    // Browsing without a connection still lists Codex but keeps the Spark exclusion.
    expect(ids).not.toContain(spark);
    expect(ids).toContain(sol);
    expect(read).not.toHaveBeenCalled();
  });

  it("falls back to the catalog when the oauth credential has no account id", async () => {
    const read = codexBackend({ "": [spark] });

    const ids = await listIds(catalogDeps({ plaintext: oauth() }));

    expect(ids).not.toContain(spark);
    expect(ids).toContain(sol);
    expect(read).not.toHaveBeenCalled();
  });

  it("never fetches the catalog with an expired token", async () => {
    const read = codexBackend({ "acct-live-test": [spark] });

    const ids = await listIds(
      catalogDeps({ plaintext: oauth("acct-live-test", Date.now() - 1_000) }),
    );

    expect(ids).not.toContain(spark);
    expect(ids).toContain(sol);
    expect(read).not.toHaveBeenCalled();
  });

  it("governs each codex model by the credential that owns it", async () => {
    const stamp = new Date("2026-01-01T00:00:00.000Z");
    const credential = (name: string, modelId: string) => ({
      id: `cred-${name}`,
      userId: actor.userId,
      provider: "openai-codex",
      label: `ChatGPT ${name}`,
      secretId: `secret-${name}`,
      createdAt: stamp,
      updatedAt: stamp,
      userPreferences: [{ modelId, thinkingLevel: null, updatedAt: stamp }],
    });
    const listFor = async (byAccount: Record<string, string[]>) => {
      codexBackend(byAccount);
      const ciphers = { "secret-a": cipher("cipher-a"), "secret-b": cipher("cipher-b") };
      const prisma = {
        userModelCredential: {
          findMany: vi.fn().mockResolvedValue([credential("a", sol), credential("b", spark)]),
        },
        secret: {
          findMany: vi.fn(async () =>
            Object.entries(ciphers).map(([id, ciphertext]) => ({ id, ciphertext })),
          ),
          findFirst: vi.fn(async ({ where }: { where: { id: "secret-a" | "secret-b" } }) => ({
            id: where.id,
            ciphertext: ciphers[where.id],
          })),
        },
      };
      const secrets = {
        load: (ciphertext: string) =>
          ciphertext === ciphers["secret-a"] ? oauth("acct-a") : oauth("acct-b"),
      };
      return listIds(
        new RPCHandler(createRouter({ prisma, secrets, env } as unknown as RouterDeps)),
      );
    };

    // Spark's preference points at account B: only B's list can unlock it.
    expect(await listFor({ "acct-a": [sol], "acct-b": [spark, sol] })).toContain(spark);
    expect(await listFor({ "acct-a": [spark, sol], "acct-b": [sol] })).not.toContain(spark);
  });

  function setDefaultDeps(plaintext: () => unknown) {
    const stamp = new Date("2026-01-01T00:00:00.000Z");
    const oauthCredential = {
      id: "cred-oauth",
      userId: actor.userId,
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "secret-oauth",
      createdAt: stamp,
      updatedAt: stamp,
      userPreferences: [],
    };
    const ciphertext = cipher("cipher-oauth");
    const upsert = vi.fn(async () => ({ id: "pref-spark" }));
    const tx = {
      userModelCredential: { findMany: vi.fn().mockResolvedValue([oauthCredential]) },
      userModelPreference: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(async () => ({ count: 0 })),
        upsert,
      },
      secret: { findFirst: vi.fn(async () => ({ id: "secret-oauth", ciphertext })) },
    };
    const transaction = vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx));
    const deps = {
      prisma: { ...tx, $transaction: transaction },
      secrets: { load: vi.fn(plaintext) },
      env,
    } as unknown as RouterDeps;
    return { handler: appHandler(deps), upsert, transaction, tx, oauthCredential };
  }

  it("lets models.setDefault pick Spark when the account's live catalog lists it", async () => {
    codexBackend({ "acct-live-test": [spark] });
    const { handler, upsert } = setDefaultDeps(() => oauth("acct-live-test"));

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: spark,
    });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_credentialId: { userId: actor.userId, credentialId: "cred-oauth" } },
      }),
    );
  });

  it("still rejects models.setDefault for Spark when the live catalog omits it", async () => {
    codexBackend({ "acct-live-test": [luna] });
    const { handler, upsert } = setDefaultDeps(() => oauth("acct-live-test"));

    const response = await call(handler, "models/setDefault", {
      provider: "openai-codex",
      modelId: spark,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      json: expect.objectContaining({
        code: "BAD_REQUEST",
        message: expect.stringMatching(/not available with your current sign-in/i),
      }),
    });
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each(["unchanged", "unavailable"] as const)(
    "reads the account's list before the transaction: %s",
    async (change) => {
      const read = codexBackend({ "acct-live-test": [spark] });
      const { handler, upsert, transaction } = setDefaultDeps(() => {
        if (change === "unavailable") throw new SecretStoreUnavailableError();
        return oauth("acct-live-test");
      });

      const response = await call(handler, "models/setDefault", {
        provider: "openai-codex",
        modelId: spark,
      });

      expect(response.status).toBe(change === "unchanged" ? 200 : 503);
      if (change === "unchanged") {
        expect(read).toHaveBeenCalledTimes(1);
        expect(read.mock.invocationCallOrder[0]).toBeLessThan(
          transaction.mock.invocationCallOrder[0]!,
        );
        expect(upsert).toHaveBeenCalled();
      } else {
        expect(read).not.toHaveBeenCalled();
        expect(upsert).not.toHaveBeenCalled();
      }
    },
  );
});
