import type { AgentRunModel, AgentRunRequest, AgentSteeringMessage } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseToolCallBudget, toolCallBudgetFor } from "../../runtime/tools/tool-host.js";
import type { TurnCheckpoint } from "./turn-checkpoint.js";
import { openTurn } from "./turn-opening.js";

const main: AgentRunModel = { provider: "fixture", id: "main" };

function runRequest(runId: string, extra: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    runId,
    botId: "fixture-bot",
    threadId: "fixture-thread",
    instructions: "",
    prompt: "Fixture request",
    tools: [],
    history: [{ id: "earlier", role: "user", content: "Earlier message" }],
    sourceMessageId: "source",
    model: main,
    ...extra,
  } as AgentRunRequest;
}

const savedTurn = (extra: Partial<TurnCheckpoint> = {}) =>
  JSON.stringify({
    version: 1,
    provider: "fixture",
    model: "main",
    systemPrompt: "",
    pendingToolCallId: "pending",
    ...extra,
  } satisfies TurnCheckpoint);

describe("openTurn", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opens a new turn with the messages that arrived while the run started", async () => {
    const steering = [
      { id: "s1", messageId: "arrived", text: "Also this" },
    ] as unknown as AgentSteeringMessage[];
    const claimSteering = vi.fn(async () => steering);
    const opened = await openTurn(
      runRequest("opening-new", { claimSteering }),
      new AbortController().signal,
    );
    expect(claimSteering).toHaveBeenCalledWith([]);
    expect(opened).toMatchObject({ saved: undefined, steering });
    expect(opened.representedHistoryIds).toEqual(["earlier", "source", "arrived"]);
    expect(opened.budget.count).toBe(0);
    releaseToolCallBudget("opening-new", false);
  });

  it("resumes a saved turn's budget and history", async () => {
    const turnCheckpoint = savedTurn({ toolCallCount: 3, historyMessageIds: ["kept"] });
    const opened = await openTurn(
      runRequest("opening-saved", { turnCheckpoint }),
      new AbortController().signal,
    );
    expect(opened.saved).toMatchObject({ pendingToolCallId: "pending" });
    expect(opened.budget.count).toBe(3);
    expect(opened.representedHistoryIds).toEqual(["kept"]);
    expect(opened.steering).toEqual([]);
    releaseToolCallBudget("opening-saved", false);
  });

  it("leaves a saved turn without kept history ids unset", async () => {
    const opened = await openTurn(
      runRequest("opening-legacy", { turnCheckpoint: savedTurn() }),
      new AbortController().signal,
    );
    expect(opened.representedHistoryIds).toBeUndefined();
    releaseToolCallBudget("opening-legacy", false);
  });

  it("lets the budget go when the turn fails to open", async () => {
    // Only a limited budget is kept between a run's turns.
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "10");
    const claimSteering = vi.fn(async () => {
      throw new Error("unavailable");
    });
    const request = runRequest("opening-failed", {
      claimSteering,
      turnCheckpoint: savedTurn({ toolCallCount: 2 }),
    });
    await expect(openTurn(request, new AbortController().signal)).rejects.toThrow("unavailable");
    expect(toolCallBudgetFor("opening-failed").count).toBe(0);
    releaseToolCallBudget("opening-failed", false);
  });

  it("keeps the budget of a run stopped while it opened", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "10");
    const stop = new AbortController();
    const claimSteering = vi.fn(async () => {
      stop.abort();
      throw new Error("stopped");
    });
    const request = runRequest("opening-stopped", {
      claimSteering,
      turnCheckpoint: savedTurn({ toolCallCount: 4 }),
    });
    await expect(openTurn(request, stop.signal)).rejects.toThrow("stopped");
    expect(toolCallBudgetFor("opening-stopped").count).toBe(4);
    releaseToolCallBudget("opening-stopped", false);
  });
});
