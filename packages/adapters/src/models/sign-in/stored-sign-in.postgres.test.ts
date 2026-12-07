import { randomUUID } from "node:crypto";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedSecretStore } from "../../secrets/secrets.js";
import { parseModelSecret, serializeModelSecret } from "../model-secret.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("stored sign-in refresh across processes (PostgreSQL contract)", () => {
  const databases: Array<ReturnType<typeof createDb>> = [];
  const users: string[] = [];
  const secrets = new EncryptedSecretStore("test-only-encryption-key");

  afterAll(async () => {
    const [first] = databases;
    if (first) {
      const prisma = asSystem(first.prisma);
      await prisma.organization.deleteMany({ where: { id: { in: users } } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    }
    for (const db of databases) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  afterEach(() => vi.unstubAllGlobals());

  // One API or worker process: its own module state and a one-connection pool, so a
  // refresh that needs a second connection while it holds the lock cannot finish.
  async function instance() {
    const db = createDb(databaseUrl!, { poolMax: 1 });
    databases.push(db);
    vi.resetModules();
    return { prisma: db.prisma, signIns: await import("./sign-in-refresh.js") };
  }

  /** A user, space and stored xAI sign-in whose token has expired. */
  async function seed(owner: Awaited<ReturnType<typeof instance>>) {
    const id = randomUUID();
    users.push(id);
    const scope = { userId: id, spaceId: id };
    const credential = {
      ...{ type: "oauth" as const, access: "acc-0", refresh: "rt-0" },
      ...{ expires: Date.now() - 1, accountId: "acct" },
    };
    const fixture = asSystem(owner.prisma);
    await fixture.user.create({
      data: { id, name: "Sign-in test", email: `${id}@example.test`, emailVerified: true },
    });
    await fixture.organization.create({
      data: { id, name: "Sign-in test", slug: id, createdAt: new Date() },
    });
    await fixture.space.create({
      data: { id, organizationId: id, name: "Sign-in test", isDefault: true },
    });
    const stored = await secrets.put(serializeModelSecret({ kind: "oauth", credential }), {
      ...{ operationId: "test", traceId: "test", spaceId: id, userId: id },
      signal: new AbortController().signal,
    });
    await fixture.secret.create({
      data: { id: stored.id, userId: id, kind: "model", ciphertext: stored.ciphertext },
    });
    await fixture.userModelCredential.create({
      data: { userId: id, provider: "xai", label: "xAI", secretId: stored.id },
    });
    return { scope, credential, secretId: stored.id };
  }

  it("spends a rotating refresh token once when processes renew the same sign-in at once", async () => {
    const processes = [await instance(), await instance(), await instance()];
    const { scope, credential, secretId } = await seed(processes[0]!);

    // xAI's token endpoint rotates refresh tokens and rejects a spent one.
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const refresh = new URLSearchParams(String(init.body)).get("refresh_token") ?? "";
      sent.push(refresh);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (refresh !== "rt-0") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: "acc-1", refresh_token: "rt-1", expires_in: 3600 });
    });
    const keys = await Promise.all(
      processes.map(({ prisma, signIns }) =>
        runAsTenant(scope, () =>
          new signIns.StoredSignIn(prisma, secrets, scope, secretId, "xai", credential).getApiKey(
            "xai",
          ),
        ),
      ),
    );

    expect(sent).toEqual(["rt-0"]);
    expect(keys).toEqual(["acc-1", "acc-1", "acc-1"]);
    const row = await asSystem(processes[0]!.prisma).secret.findUniqueOrThrow({
      where: { id: secretId },
    });
    expect(parseModelSecret(await secrets.load(row.ciphertext, secretId))).toMatchObject({
      credential: { refresh: "rt-1", accountId: "acct" },
    });
  });
});
