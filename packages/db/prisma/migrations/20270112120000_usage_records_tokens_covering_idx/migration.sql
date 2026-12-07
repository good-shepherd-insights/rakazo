-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction.
-- Replaces usage_records_spaceId_userId_createdAt_covering_idx, which goes with the cost columns
-- 20270113000000_drop_billing drops: every column the usage reports read, so they scan the index alone.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "usage_records_spaceId_userId_createdAt_tokens_idx" ON "usage_records"("spaceId", "userId", "createdAt") INCLUDE ("operationKind", "provider", "model", "botId", "runId", "parentRunId", "inputTokens", "outputTokens", "totalTokens", "cacheReadTokens");
