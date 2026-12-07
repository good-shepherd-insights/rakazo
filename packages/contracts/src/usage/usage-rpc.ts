import { oc } from "@orpc/contract";
import * as z from "zod";
import {
  PlanLimitsSchema,
  UsageBreakdownInputSchema,
  UsageBreakdownSchema,
  UsageRecordSchema,
  UsageSummarySchema,
} from "./usage.js";

export const usageRpc = {
  usage: {
    list: oc.output(z.array(UsageRecordSchema)),
    summary: oc.output(UsageSummarySchema),
    breakdown: oc.input(UsageBreakdownInputSchema).output(UsageBreakdownSchema),
    /** Subscription sign-ins whose allowance could be read; others are left out. */
    limits: oc.output(z.array(PlanLimitsSchema)),
  },
};
