-- Model provider ids follow Mastra's provider registry, which now lists Rakazo's models: saved
-- connections, choices, defaults, history and AI data consents move to the id Mastra uses for
-- the same provider. The Qwen individual plans join the team plans: both called the same hosts
-- (token-plan.maas.qwencloudapi.com and token-plan.maas.qianwenaiapi.com), which are Mastra's
-- `alibaba-token-plan` and `alibaba-token-plan-cn`.
CREATE TEMP TABLE "mastra_provider_ids" ("old" TEXT PRIMARY KEY, "new" TEXT NOT NULL) ON COMMIT DROP;
INSERT INTO "mastra_provider_ids" VALUES
  ('together', 'togetherai'),
  ('fireworks', 'fireworks-ai'),
  ('zai', 'zai-coding-plan'),
  ('zai-coding-cn', 'zhipuai-coding-plan'),
  ('ant-ling', 'bailing'),
  ('kimi-coding', 'kimi-code-plan-cn'),
  ('qwen-token-plan', 'alibaba-token-plan'),
  ('qwen-token-plan-individual', 'alibaba-token-plan'),
  ('qwen-token-plan-cn', 'alibaba-token-plan-cn'),
  ('qwen-token-plan-individual-cn', 'alibaba-token-plan-cn'),
  ('vercel-ai-gateway', 'vercel');

DO $$
DECLARE m RECORD;
BEGIN
  FOR m IN SELECT * FROM "mastra_provider_ids" ORDER BY "old" LOOP
    -- A role choice is unique per model and connection. Two old ids only meet when both chose the
    -- same model with no connection pinned, the same choice once they are one provider: one stays.
    DELETE FROM "space_model_role_choices" AS c
    WHERE c."provider" = m."old" AND c."credentialId" IS NULL AND EXISTS (
      SELECT 1 FROM "space_model_role_choices" AS o
      WHERE o."provider" = m."new" AND o."spaceId" = c."spaceId"
        AND o."userId" IS NOT DISTINCT FROM c."userId" AND o."role" = c."role"
        AND o."modelId" = c."modelId" AND o."credentialId" IS NULL);
    DELETE FROM "user_model_role_choices" AS c
    WHERE c."provider" = m."old" AND c."credentialId" IS NULL AND EXISTS (
      SELECT 1 FROM "user_model_role_choices" AS o
      WHERE o."provider" = m."new" AND o."userId" = c."userId" AND o."role" = c."role"
        AND o."modelId" = c."modelId" AND o."credentialId" IS NULL);
    UPDATE "space_model_role_choices" SET "provider" = m."new" WHERE "provider" = m."old";
    UPDATE "user_model_role_choices" SET "provider" = m."new" WHERE "provider" = m."old";
    UPDATE "user_model_credentials" SET "provider" = m."new" WHERE "provider" = m."old";
    UPDATE "organization_model_connections" SET "provider" = m."new" WHERE "provider" = m."old";
    UPDATE "space_members" SET "organizationModelProvider" = m."new"
      WHERE "organizationModelProvider" = m."old";
    UPDATE "deployment_settings" SET "defaultModelProvider" = m."new"
      WHERE "defaultModelProvider" = m."old";
    UPDATE "deployment_settings" SET "deploymentModelProvider" = m."new"
      WHERE "deploymentModelProvider" = m."old";
    UPDATE "bots" SET "modelProvider" = m."new" WHERE "modelProvider" = m."old";
    UPDATE "routines" SET "modelProvider" = m."new" WHERE "modelProvider" = m."old";
    UPDATE "steering_messages" SET "modelProvider" = m."new" WHERE "modelProvider" = m."old";
    UPDATE "runs" SET "modelProvider" = m."new" WHERE "modelProvider" = m."old";
    UPDATE "usage_records" SET "provider" = m."new" WHERE "provider" = m."old";
    -- A consent is kept under the sha256 of `JSON.stringify([use, provider, endpoint])`
    -- (`aiRecipient`): a model provider's own host has no endpoint, so its consent is granted
    -- again under the new id's key. The old key stays, matching nothing.
    INSERT INTO "ai_data_consents" ("userId", "spaceId", "recipientKey", "version", "grantedAt")
    SELECT c."userId", c."spaceId",
      encode(sha256(convert_to('["model","' || m."new" || '",""]', 'UTF8')), 'hex'),
      c."version", c."grantedAt"
    FROM "ai_data_consents" AS c
    WHERE c."recipientKey" =
      encode(sha256(convert_to('["model","' || m."old" || '",""]', 'UTF8')), 'hex')
    ON CONFLICT ("userId", "spaceId", "recipientKey") DO NOTHING;
  END LOOP;
END $$;
