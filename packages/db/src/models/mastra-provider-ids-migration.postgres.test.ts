import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

/** The key `aiRecipient` stores a model provider's consent under, for its own host. */
const consentKey = (provider: string) =>
  createHash("sha256")
    .update(JSON.stringify(["model", provider, ""]))
    .digest("hex");

const TABLES = [
  `user_model_credentials (id TEXT PRIMARY KEY, provider TEXT NOT NULL)`,
  `organization_model_connections (id TEXT PRIMARY KEY, provider TEXT NOT NULL)`,
  `space_members (id TEXT PRIMARY KEY, "organizationModelProvider" TEXT)`,
  `deployment_settings (id TEXT PRIMARY KEY, "defaultModelProvider" TEXT, "deploymentModelProvider" TEXT)`,
  `bots (id TEXT PRIMARY KEY, "modelProvider" TEXT)`,
  `routines (id TEXT PRIMARY KEY, "modelProvider" TEXT)`,
  `steering_messages (id TEXT PRIMARY KEY, "modelProvider" TEXT)`,
  `runs (id TEXT PRIMARY KEY, "modelProvider" TEXT)`,
  `usage_records (id TEXT PRIMARY KEY, provider TEXT NOT NULL)`,
  `space_model_role_choices (id TEXT PRIMARY KEY, "spaceId" TEXT NOT NULL, "userId" TEXT, role TEXT NOT NULL, provider TEXT NOT NULL, "modelId" TEXT NOT NULL, "credentialId" TEXT)`,
  `user_model_role_choices (id TEXT PRIMARY KEY, "userId" TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL, "modelId" TEXT NOT NULL, "credentialId" TEXT)`,
  `ai_data_consents ("userId" TEXT NOT NULL, "spaceId" TEXT NOT NULL, "recipientKey" TEXT NOT NULL, version TEXT NOT NULL, "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("userId", "spaceId", "recipientKey"))`,
];

describePostgres("Mastra provider id migration (PostgreSQL)", () => {
  it("moves every saved provider id, keeps every choice and connection, and keeps consents", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Temporary tables shadow the real ones; this test never alters real rows.
      for (const table of TABLES) await client.query(`CREATE TEMP TABLE ${table} ON COMMIT DROP`);
      await client.query(`CREATE UNIQUE INDEX ON pg_temp.space_model_role_choices
        ("spaceId", "userId", role, provider, "modelId", "credentialId") NULLS NOT DISTINCT`);
      await client.query(`CREATE UNIQUE INDEX ON pg_temp.user_model_role_choices
        ("userId", role, provider, "modelId", "credentialId") NULLS NOT DISTINCT`);
      await client.query(`INSERT INTO user_model_credentials VALUES
        ('c1', 'together'), ('c2', 'qwen-token-plan'), ('c3', 'qwen-token-plan-individual'),
        ('c4', 'vercel-ai-gateway'), ('c5', 'anthropic')`);
      await client.query(`INSERT INTO organization_model_connections VALUES ('o1', 'zai')`);
      await client.query(`INSERT INTO space_members VALUES ('m1', 'ant-ling')`);
      await client.query(
        `INSERT INTO deployment_settings VALUES ('default', 'fireworks', 'kimi-coding')`,
      );
      await client.query(`INSERT INTO bots VALUES ('b1', 'zai-coding-cn')`);
      await client.query(`INSERT INTO routines VALUES ('r1', 'qwen-token-plan-cn')`);
      await client.query(
        `INSERT INTO steering_messages VALUES ('s1', 'qwen-token-plan-individual-cn')`,
      );
      await client.query(`INSERT INTO runs VALUES ('run1', 'together')`);
      await client.query(`INSERT INTO usage_records VALUES ('u1', 'vercel-ai-gateway')`);
      // Both Qwen plans chose the same model: on their own connections, and with none pinned.
      await client.query(`INSERT INTO space_model_role_choices VALUES
        ('sc1', 'space', 'user', 'main', 'qwen-token-plan', 'qwen3', 'c2'),
        ('sc2', 'space', 'user', 'main', 'qwen-token-plan-individual', 'qwen3', 'c3'),
        ('sc3', 'space', 'user', 'judge', 'qwen-token-plan', 'qwen3', NULL),
        ('sc4', 'space', 'user', 'judge', 'qwen-token-plan-individual', 'qwen3', NULL)`);
      await client.query(`INSERT INTO user_model_role_choices VALUES
        ('uc1', 'user', 'main', 'together', 'llama', 'c1'),
        ('uc2', 'user', 'judge', 'together', 'llama', NULL),
        ('uc3', 'user', 'judge', 'togetherai', 'llama', NULL)`);
      await client.query(
        `INSERT INTO ai_data_consents ("userId", "spaceId", "recipientKey", version) VALUES
          ('user', 'space', $1, 'v1'), ('user', 'space', $2, 'v1')`,
        [consentKey("vercel-ai-gateway"), consentKey("anthropic")],
      );

      await client.query(
        await readFile(
          new URL(
            "../../prisma/migrations/20270114000000_mastra_provider_ids/migration.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );

      const column = async (sql: string) => (await client.query(sql)).rows;
      expect(await column(`SELECT id, provider FROM user_model_credentials ORDER BY id`)).toEqual([
        { id: "c1", provider: "togetherai" },
        { id: "c2", provider: "alibaba-token-plan" },
        { id: "c3", provider: "alibaba-token-plan" },
        { id: "c4", provider: "vercel" },
        { id: "c5", provider: "anthropic" },
      ]);
      expect(await column(`SELECT provider FROM organization_model_connections`)).toEqual([
        { provider: "zai-coding-plan" },
      ]);
      expect(await column(`SELECT "organizationModelProvider" AS p FROM space_members`)).toEqual([
        { p: "bailing" },
      ]);
      expect(
        await column(
          `SELECT "defaultModelProvider" AS d, "deploymentModelProvider" AS p FROM deployment_settings`,
        ),
      ).toEqual([{ d: "fireworks-ai", p: "kimi-code-plan-cn" }]);
      expect(await column(`SELECT "modelProvider" AS p FROM bots`)).toEqual([
        { p: "zhipuai-coding-plan" },
      ]);
      expect(await column(`SELECT "modelProvider" AS p FROM routines`)).toEqual([
        { p: "alibaba-token-plan-cn" },
      ]);
      expect(await column(`SELECT "modelProvider" AS p FROM steering_messages`)).toEqual([
        { p: "alibaba-token-plan-cn" },
      ]);
      expect(await column(`SELECT "modelProvider" AS p FROM runs`)).toEqual([{ p: "togetherai" }]);
      expect(await column(`SELECT provider FROM usage_records`)).toEqual([{ provider: "vercel" }]);
      // Choices on their own connections stay apart; the one unpinned duplicate becomes one row.
      expect(await column(`SELECT id, provider FROM space_model_role_choices ORDER BY id`)).toEqual(
        [
          { id: "sc1", provider: "alibaba-token-plan" },
          { id: "sc2", provider: "alibaba-token-plan" },
          { id: "sc3", provider: "alibaba-token-plan" },
        ],
      );
      // An unpinned choice already saved under the new id is the same choice: the old row goes.
      expect(await column(`SELECT id, provider FROM user_model_role_choices ORDER BY id`)).toEqual([
        { id: "uc1", provider: "togetherai" },
        { id: "uc3", provider: "togetherai" },
      ]);
      const keys = (await column(`SELECT "recipientKey" AS k FROM ai_data_consents`)).map(
        (row) => row.k,
      );
      expect(keys).toEqual(expect.arrayContaining([consentKey("vercel"), consentKey("anthropic")]));
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  });
});
