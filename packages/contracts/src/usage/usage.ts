import * as z from "zod";
import { Id } from "../ids.js";

export const UsageRecordSchema = z.object({
  id: Id,
  botId: Id.nullable(),
  runId: Id.nullable(),
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  cacheReadTokens: z.number().int().nullable().optional(),
  cacheWriteTokens: z.number().int().nullable().optional(),
  cacheWrite1hTokens: z.number().int().nullable().optional(),
  reasoningTokens: z.number().int().nullable().optional(),
  totalTokens: z.number().int().nullable().optional(),
  usageSource: z.string().nullable().optional(),
  callId: z.string().nullable().optional(),
  operationId: z.string().nullable().optional(),
  operationKind: z
    .enum(["answer", "setup", "retrieval", "subagent", "compaction", "image", "video"])
    .optional(),
  parentRunId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  createdAt: z.string(),
});

export type UsageRecord = z.infer<typeof UsageRecordSchema>;

/** Token totals are null when any counted call lacks that figure. */
const UsageTotalsSchema = z.object({
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable().optional(),
  modelCalls: z.number().optional(),
});
export const UsageSummarySchema = UsageTotalsSchema.extend({
  runs: z.number(),
  models: z
    .array(UsageTotalsSchema.required().extend({ provider: z.string(), model: z.string() }))
    .optional(),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const UsageDateRangeSchema = z.enum(["today", "7d", "30d", "all"]);
export type UsageDateRange = z.infer<typeof UsageDateRangeSchema>;

export const UsageBreakdownInputSchema = z.object({
  /** Omit to add up every Space the member belongs to. */
  spaceId: Id.optional(),
  /** Omit or null to include every bot. */
  botId: Id.nullish(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  range: UsageDateRangeSchema.default("30d"),
});
export type UsageBreakdownInput = z.infer<typeof UsageBreakdownInputSchema>;

export const UsageBreakdownModelSchema = UsageTotalsSchema.required().extend({
  provider: z.string(),
  model: z.string(),
  /** Input read from the provider's cache, which `inputTokens` leaves out; null when any call lacks the figure. */
  cachedTokens: z.number().nullable(),
});

export const UsageBreakdownPointSchema = UsageTotalsSchema.required().extend({
  /** The bucket's first day in the member's timezone, YYYY-MM-DD. */
  date: z.string(),
});

export const UsageBreakdownBotSchema = z.object({
  id: Id,
  /** Null for a bot removed without a record of its name. */
  name: z.string().nullable(),
  deleted: z.boolean(),
  runs: z.number(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable(),
  modelCalls: z.number(),
});
export type UsageBreakdownBot = z.infer<typeof UsageBreakdownBotSchema>;

export const UsageBreakdownRoutineSchema = UsageTotalsSchema.required().extend({
  /**
   * Null for everything no routine started: chats, messages from other bots, background work,
   * and the runs of a routine that was since deleted.
   */
  id: Id.nullable(),
  name: z.string().nullable(),
  /** The routine's bot, which tells two routines with one name apart. */
  botName: z.string().nullable(),
  runs: z.number(),
});

export const UsageBreakdownSchema = z.object({
  range: UsageDateRangeSchema,
  /** Each bot with usage in the range, for the bot selector. */
  bots: z.array(UsageBreakdownBotSchema),
  /** Every model used in the range, for the model selector. */
  modelOptions: z.array(z.object({ provider: z.string(), model: z.string() })),
  totals: UsageTotalsSchema.required().extend({
    runs: z.number(),
    /** The token total adds up only the calls that reported a count; some did not. */
    tokensPartial: z.boolean().optional(),
  }),
  models: z.array(UsageBreakdownModelSchema),
  /** The selection split by the routine that started each run, largest first. */
  routines: z.array(UsageBreakdownRoutineSchema),
  /** One point per day, or per month for an all-time history longer than two months. */
  overTimeUnit: z.enum(["day", "month"]),
  overTime: z.array(UsageBreakdownPointSchema),
});
export type UsageBreakdown = z.infer<typeof UsageBreakdownSchema>;
