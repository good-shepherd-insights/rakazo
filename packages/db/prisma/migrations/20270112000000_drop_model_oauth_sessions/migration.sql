-- deferred
-- Subscription sign-ins live in the API process that began them; nothing reads this table.
DROP TABLE IF EXISTS "model_oauth_sessions";
