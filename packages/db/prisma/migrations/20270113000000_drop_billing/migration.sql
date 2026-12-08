-- deferred
-- The app no longer charges for use: drop plans, model credits, their journal, referrals, partner
-- sales, access grants, allowances and cost accounting. Usage keeps its token counts.

-- The journal's triggers on usage_records go first, so the functions and tables they use can.
DROP TRIGGER IF EXISTS usage_audit_write ON usage_records;
DROP TRIGGER IF EXISTS usage_audit_revision ON usage_records;

DROP TABLE IF EXISTS "model_credit_lots" CASCADE;
DROP TABLE IF EXISTS "model_credit_entries" CASCADE;
DROP TABLE IF EXISTS "free_byok_tiers" CASCADE;
DROP TABLE IF EXISTS "model_credit_accounts" CASCADE;
DROP TABLE IF EXISTS "billing_audit_events" CASCADE;
DROP TABLE IF EXISTS "billing_accounts" CASCADE;
DROP TABLE IF EXISTS "referrals" CASCADE;
DROP TABLE IF EXISTS "referral_codes" CASCADE;
DROP TABLE IF EXISTS "partner_sales" CASCADE;
DROP TABLE IF EXISTS "access_grants" CASCADE;
DROP TABLE IF EXISTS "computer_allowance_grants" CASCADE;
DROP TABLE IF EXISTS "media_charges" CASCADE;
DROP TABLE IF EXISTS "speech_costs" CASCADE;
DROP TABLE IF EXISTS "meeting_allowance_uses" CASCADE;

DROP FUNCTION IF EXISTS billing_audit_usage();
DROP FUNCTION IF EXISTS billing_audit_credit();
DROP FUNCTION IF EXISTS billing_audit_lot();
DROP FUNCTION IF EXISTS billing_audit_account_closed();
DROP FUNCTION IF EXISTS billing_audit_revision();
DROP FUNCTION IF EXISTS billing_audit_immutable();
DROP FUNCTION IF EXISTS billing_credit_identity_immutable();

-- Dropping fundingSource and costUsd also drops usage_records_spaceId_userId_createdAt_covering_idx,
-- which usage_records_spaceId_userId_createdAt_tokens_idx replaces.
ALTER TABLE "usage_records"
  DROP COLUMN IF EXISTS "fundingSource",
  DROP COLUMN IF EXISTS "costUsd",
  DROP COLUMN IF EXISTS "currency",
  DROP COLUMN IF EXISTS "auditRevision",
  DROP COLUMN IF EXISTS "costSource",
  DROP COLUMN IF EXISTS "pricingVersion",
  DROP COLUMN IF EXISTS "pricingSnapshot",
  DROP COLUMN IF EXISTS "billing";

ALTER TABLE "user"
  DROP COLUMN IF EXISTS "signupPartnerClickId",
  DROP COLUMN IF EXISTS "pendingCreditsConnect",
  DROP COLUMN IF EXISTS "billingTrialUsedAt",
  DROP COLUMN IF EXISTS "byokTrialUsedAt",
  DROP COLUMN IF EXISTS "modelCreditGrantedAt",
  DROP COLUMN IF EXISTS "byokTrialCheckoutOrganizationId",
  DROP COLUMN IF EXISTS "byokTrialCheckoutExpiresAt",
  DROP COLUMN IF EXISTS "modelCreditCapMicros";

ALTER TABLE "deployment_settings" DROP COLUMN IF EXISTS "modelCreditsEnabled";

-- A model chosen on Rakazo credits has nothing left to run on, so the choice goes. Dropping the
-- column also drops the unique index that named it, which is rebuilt on the columns left.
DELETE FROM "space_model_role_choices" WHERE "creditOfferingId" IS NOT NULL;
DELETE FROM "user_model_role_choices" WHERE "creditOfferingId" IS NOT NULL;
ALTER TABLE "space_model_role_choices" DROP COLUMN IF EXISTS "creditOfferingId";
ALTER TABLE "user_model_role_choices" DROP COLUMN IF EXISTS "creditOfferingId";
CREATE UNIQUE INDEX IF NOT EXISTS "space_model_role_choices_model_connection_key"
  ON "space_model_role_choices"("spaceId", "userId", "role", "provider", "modelId", "credentialId")
  NULLS NOT DISTINCT;
CREATE UNIQUE INDEX IF NOT EXISTS "user_model_role_choices_model_connection_key"
  ON "user_model_role_choices"("userId", "role", "provider", "modelId", "credentialId")
  NULLS NOT DISTINCT;
