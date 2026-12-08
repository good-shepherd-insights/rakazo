import type { AgentRunRequest, AgentToolCompletion } from "@rakazo/adapter-kit";
import type { ToolStepCall } from "@rakazo/contracts";
import { storedImageMimeType } from "@rakazo/contracts";
import { isForeignKeyViolation } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { PICTURE_READING_TOOLS } from "../../media/tool-result-image.js";
import { READ_TOOL_RESULT } from "../../runtime/context/tool-result-recovery.tool-definition.js";
import {
  keptArgument,
  keptToolResult,
  readsMeetingTranscript,
  redactToolArgsForReview,
  replyResultMax,
  SECRET_TOOL,
} from "../../runtime/transcript/kept-text.js";
import { storeStepScreenshot } from "../../storage/thread-artifacts.js";
import type { ReplyState, RunContext } from "../assembly/run-context.js";
import { toolCompletionOutcome } from "./tool-completion-audit.js";

/**
 * A call's arguments as the model sent them, for later turns to replay: the run's secrets and
 * credential-like keys redacted as for an approval review, and only very long texts bounded.
 */
export function keptToolArguments(args: unknown, secrets: string[]): ToolStepCall["arguments"] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "{}";
  return JSON.stringify(
    keptArgument(redactToolArgsForReview(args as Record<string, unknown>, secrets), 0, secrets),
  );
}

/** Stands in for an image a call returned; replay says what the bot wrote after seeing it. */
export const IMAGE_NOT_KEPT = "[image not kept]";

/** Whether a call whose result may be kept returned an image. */
function returnedImage(completion: AgentToolCompletion): boolean {
  if (
    completion.paused ||
    SECRET_TOOL.test(completion.name) ||
    readsMeetingTranscript(completion.name) ||
    completion.name === READ_TOOL_RESULT ||
    completion.error !== undefined
  )
    return false;
  const content = (completion.result as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) && content.some((part) => part?.type === "image");
}

/**
 * Whether a run may replay what this bot's earlier replies' tools were sent and returned. Only a
 * run the owner started themselves, directly in their own chat or with their own team-chat
 * message, gets them, and so does an inbound event (a webhook, email, GitHub or chat-app event)
 * for the owner's own routine. Every other run (other bots, connected agents, channels,
 * schedules, other members, guests, and any trigger added later) sees those replies as everyone
 * did, so tool output never reaches someone it wasn't for.
 */
export function runReplaysToolHistory(
  trigger: string,
  source: { fromUser: boolean; nonOwnerChat: boolean },
): boolean {
  if (source.nonOwnerChat) return false;
  switch (trigger) {
    case "user":
    case "call_end":
      return true;
    case "follow_up":
      return source.fromUser;
    case "messaging":
      // Only the owner's own message: a channel or another person is nonOwnerChat above.
      return true;
    // Its reply stays in the owner's chat, read by those who could already ask there, and the
    // event already counts as outside content, so replay adds no reader and lifts no guard.
    // Without its real calls, a model answering many events copies their text summary instead.
    case "webhook":
      return true;
    // A run resumed after its question or a takeover is the same run, keeping its own trigger and
    // source, so it inherits the original's answer here. A run recorded as "resume" names no
    // original run to trace, so it is refused with every other trigger.
    default:
      return false;
  }
}

/** Adds a finished call's result to the call its step keeps, within the reply's result budget. */
export function keepToolStepResult(
  reply: Pick<
    ReplyState,
    "toolStepCalls" | "keptResultChars" | "latestScreenshot" | "earlyCompletions"
  >,
  completion: AgentToolCompletion,
  secrets: string[],
): void {
  const call = reply.toolStepCalls.get(completion.executionId);
  if (!call) {
    // A fast call can finish before its own call event is handled; that handler keeps it then.
    reply.earlyCompletions ??= new Map();
    reply.earlyCompletions.set(completion.executionId, completion);
    return;
  }
  // An error, an error result or a non-zero exit, as the step's outcome counts it.
  const failed = toolCompletionOutcome(completion) === "failed" ? ({ failed: true } as const) : {};
  // Once the reply's budget is spent, later calls keep how they ended but not what they returned,
  // except that one returned an image: without that, a later turn reads a picture the bot looked
  // at as one that never came back.
  const max = replyResultMax(reply.keptResultChars);
  const result =
    max !== undefined
      ? keptToolResult(completion, secrets, max)
      : returnedImage(completion)
        ? IMAGE_NOT_KEPT
        : undefined;
  if (result !== undefined) reply.keptResultChars += result.length;
  const image = screenshotOf(completion);
  if (image) reply.latestScreenshot = { executionId: completion.executionId, ...image };
  reply.toolStepCalls.set(completion.executionId, {
    ...call,
    ...(result === undefined ? {} : { result }),
    ...failed,
  });
}

/**
 * Whether replayed history hands the model any kept result or screenshot. Such text could carry
 * injected instructions, even from a tool that reads the bot's own state (a saved page holds what
 * an earlier run copied in), so the run starts as one that has read outside content.
 */
export function historyReplaysOutsideContent(history: AgentRunRequest["history"]): boolean {
  return history.some((entry) =>
    entry.segments?.some(
      (segment) =>
        "steps" in segment &&
        segment.steps.some((step) =>
          step.calls?.some((call) => call.result !== undefined || call.image !== undefined),
        ),
    ),
  );
}

/** The kept results replayed history hands the model, oldest first. */
export function historyToolResults(history: AgentRunRequest["history"]): unknown[] {
  return history.flatMap((entry) =>
    (entry.segments ?? []).flatMap((segment) =>
      "steps" in segment
        ? segment.steps.flatMap((step) =>
            (step.calls ?? []).flatMap((call) => (call.result === undefined ? [] : [call.result])),
          )
        : [],
    ),
  );
}

/** The image a call returned (a screenshot), when it is one this product stores. */
function screenshotOf(completion: AgentToolCompletion) {
  if (
    completion.paused ||
    completion.error !== undefined ||
    SECRET_TOOL.test(completion.name) ||
    PICTURE_READING_TOOLS.has(completion.name)
  )
    return undefined;
  const content = (completion.result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const part = content.findLast((item: { type?: unknown }) => item?.type === "image") as
    | { data?: unknown; mimeType?: unknown }
    | undefined;
  const mimeType =
    typeof part?.mimeType === "string" ? storedImageMimeType(part.mimeType) : undefined;
  if (!mimeType || typeof part?.data !== "string") return undefined;
  return { mimeType, data: new Uint8Array(Buffer.from(part.data, "base64")) };
}

/**
 * Saves the screenshot the reply's last image-returning call took, and points that call at it, so
 * a later turn replays the reply with the image as the bot saw it. Saved once, with the reply, so
 * the stored reply (and its replay) never changes afterwards. A failed save leaves the call as
 * `[image not kept]`, as before.
 */
export async function saveLatestStepScreenshot(ctx: RunContext): Promise<void> {
  const { reply } = ctx.state;
  const shot = reply.latestScreenshot;
  reply.latestScreenshot = undefined;
  const call = shot && reply.toolStepCalls.get(shot.executionId);
  if (!shot || !call || !ctx.deps.artifacts) return;
  try {
    const artifactId = await storeStepScreenshot(
      { prisma: ctx.deps.prisma, artifacts: ctx.deps.artifacts },
      {
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        botId: ctx.bot.id,
        groupId: ctx.thread.groupId ?? undefined,
        runId: ctx.runId,
        operationId: `${ctx.runId}:${shot.executionId}:screenshot`,
        image: shot,
      },
    );
    reply.toolStepCalls.set(shot.executionId, { ...call, image: { artifactId } });
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      const bot = await bestEffort(
        "check the screenshot's bot after a rejected save",
        ctx.deps.prisma.bot.findUnique({
          where: { id: ctx.bot.id, spaceId: ctx.run.spaceId },
          select: { id: true },
        }),
      );
      if (bot === null) return;
    }
    getLogger().error("step screenshot save", error);
  }
}
