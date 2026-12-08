import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EvalCase, Evidence } from "./cases.js";
import { caseKey, runFingerprint } from "./fingerprint.js";
import { regradeTrial } from "./grading.js";
import type { EvalJudge } from "./judge.js";
import type { JudgeSettings, RecordedJudge } from "./judge-identity.js";
import type { TrialResult } from "./report.js";
import { emptyTrial, evidenceSnapshot } from "./report.js";
import type { StoredReport } from "./run-store.js";
import { RunStore } from "./run-store.js";

const scenario: EvalCase = {
  id: "lease",
  purpose: "Recall the lease notice period",
  steps: [{ ask: "What notice does the lease need?" }],
  grade: (e) => [{ id: "answered", pass: e.text.length > 0 }],
  judge: (e) => ({ rubric: "States 90 days", evidence: e.text }),
  observe: (e) => ({ searched: e.toolNames.includes("search_history") }),
};

describe("run fingerprint", () => {
  it("combines case fingerprints in any order and leaves out cases without one", () => {
    expect(runFingerprint({ a: "1", b: "2" })).toBe(runFingerprint({ b: "2", a: "1" }));
    expect(runFingerprint({ a: "1", b: null })).toBe(runFingerprint({ a: "1" }));
    expect(runFingerprint({ a: "1" })).not.toBe(runFingerprint({ a: "2" }));
    expect(runFingerprint({ a: null })).toBeNull();
  });
});

const evidence = (text: string) =>
  ({ text, toolNames: ["search_history"], files: {} }) as unknown as Evidence;
function trial(n: number, overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    ...emptyTrial("lease", n),
    strategy: "current",
    status: "passed",
    category: null,
    reason: null,
    criteria: [
      { id: "answered", pass: true },
      { id: "semantic-outcome", pass: true },
    ],
    judgment: { pass: true, reason: "Says 90 days" },
    evidence: evidence("90 days"),
    costUsd: 0.01,
    ...overrides,
  };
}
const settings: JudgeSettings = {
  endpoint: "0123456789ab",
  maxOutputTokens: 2048,
  reasoning: null,
  thinkingLevel: null,
};
const recordedJudge: RecordedJudge = {
  model: "judge-model",
  rubricVersion: "meaning-v1",
  settings,
};
const report = (
  trials: TrialResult[],
  options: {
    fingerprint?: string | null;
    judge?: RecordedJudge & { costUsd?: number | null };
  } = {},
): StoredReport => ({
  suite: "recall",
  startedAt: "2026-11-13T00:00:00.000Z",
  model: "fixture-model",
  provider: "openai-compatible",
  fixtureVersion: "recall-v1",
  caseFixtureVersions: { lease: "recall-v1" },
  codeRevision: "abc",
  judge: options.judge ?? recordedJudge,
  ...(options.fingerprint === null
    ? {}
    : {
        fingerprint: {
          run: (options.fingerprint ?? "f1").padStart(64, "0"),
          cases: { [caseKey("lease", "current")]: options.fingerprint ?? "f1" },
        },
      }),
  workflowTotals: { costUsd: 0.03 },
  trials,
});

describe("run store", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const store = () => {
    dir = mkdtempSync(path.join(tmpdir(), "rakazo-run-store-"));
    return new RunStore(dir);
  };

  it("indexes each run with its counts and keeps a rerun beside the first", () => {
    const s = store();
    const first = s.save(report([trial(1), trial(2, { status: "failed", category: "agent" })]));
    expect(first).toMatchObject({
      fingerprint: "f1".padStart(64, "0"),
      path: path.join("f1".padStart(64, "0"), "report.json.gz"),
      trials: { planned: 2, attempted: 2, passed: 1, run: 2, reused: 0, regraded: 0 },
      costUsd: { new: 0.03, trials: 0.02 },
      judge: { model: "judge-model", rubricVersion: "meaning-v1" },
      cases: { "lease/current": "f1" },
    });
    // Reruns of one fingerprint, even with the same start time, sit beside each other.
    const again = s.save(report([trial(1)]));
    const third = s.save(report([trial(1)]));
    expect(new Set([first.path, again.path, third.path]).size).toBe(3);
    expect(readdirSync(path.join(dir, "f1".padStart(64, "0")))).toHaveLength(3);
    expect(s.entries()).toHaveLength(3);
  });

  it("leaves new spend unknown when the judge's cost is unknown", () => {
    const run = report([trial(1)], { judge: { ...recordedJudge, costUsd: null } });
    expect(store().save(run).costUsd.new).toBeNull();
  });

  it("keys a report without a fingerprint by its content", () => {
    const s = store();
    const legacy = s.save(report([trial(1)], { fingerprint: null }), { label: "clean-v7/main" });
    expect(legacy).toMatchObject({ legacy: true, label: "clean-v7/main" });
    expect(() => s.save(report([trial(1)], { fingerprint: null }))).toThrow("already");
    // A fingerprint that is not a hash never becomes a path.
    const edited = report([trial(1)]);
    edited.fingerprint = { run: "../../outside", cases: { "lease/current": "f1" } };
    expect(s.save(edited)).toMatchObject({
      legacy: true,
      fingerprint: expect.stringMatching(/^legacy-/),
    });
  });
});

describe("regrading a stored trial", () => {
  it("grades the stored evidence with the current judge, without running the bot", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: false, reason: "Says 60 days" }));
    const result = await regradeTrial(scenario, trial(1), judge, 1000);
    expect(judge).toHaveBeenCalledWith(
      { rubric: "States 90 days", evidence: "90 days" },
      expect.any(AbortSignal),
    );
    expect(result).toMatchObject({
      status: "failed",
      category: "agent",
      reason: "Outcome criteria failed",
      judgment: { pass: false, reason: "Says 60 days" },
      criteria: [
        { id: "answered", pass: true },
        { id: "semantic-outcome", pass: false },
      ],
      observations: { searched: { present: true } },
      evidence: evidence("90 days"),
    });
  });

  it("grades a deterministic failure again and keeps a trial that never reached grading", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "fine" }));
    const failed = trial(1, {
      status: "failed",
      category: "agent",
      reason: "Outcome criteria failed",
      criteria: [{ id: "answered", pass: false }],
      judgment: undefined,
      evidence: evidence(""),
    });
    expect(await regradeTrial(scenario, failed, judge, 1000)).toMatchObject({
      status: "failed",
      reason: "Outcome criteria failed",
      criteria: [{ id: "answered", pass: false }],
    });
    const early = trial(2, {
      status: "failed",
      category: "product",
      criteria: [],
      reason: "x",
      evidence: undefined,
    });
    expect(await regradeTrial(scenario, early, judge, 1000)).toEqual(early);
    expect(judge).not.toHaveBeenCalled();
  });

  it("gives judges back the maps a stored trial was graded on", async () => {
    const mapped: EvalCase = {
      ...scenario,
      judge: (e) => ({
        rubric: "Drafted",
        evidence: [...(e.apps!.mail as unknown as { drafts: Map<string, string> }).drafts.values()],
      }),
    };
    const live = {
      ...evidence("done"),
      apps: { mail: { drafts: new Map([["d1", "Hi https://private.test/x"]]) } },
    };
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "ok" }));
    await regradeTrial(mapped, trial(1, { evidence: evidenceSnapshot(live, []) }), judge, 1000);
    // Fixture links stay so the regrade sees what the live grade saw; credentials do not.
    expect(judge).toHaveBeenCalledWith(
      { rubric: "Drafted", evidence: ["Hi https://private.test/x"] },
      expect.anything(),
    );
    expect(JSON.stringify(evidenceSnapshot({ key: "sk-live123 and k1" }, ["k1"]))).toBe(
      '{"key":"[redacted] and [redacted]"}',
    );
  });

  it("grades a trial that had no criteria and gives checks back the dates they were graded on", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: true, reason: "fine" }));
    const dated: EvalCase = {
      ...scenario,
      judge: undefined,
      observe: undefined,
      grade: (e) => [
        { id: "clock", pass: (e as unknown as { now: Date }).now.getTime() === 1_000 },
      ],
    };
    const empty = trial(1, {
      status: "failed",
      category: "agent",
      criteria: [],
      evidence: evidenceSnapshot({ now: new Date(1_000) }, []),
    });
    expect(await regradeTrial(dated, empty, judge, 1000)).toMatchObject({
      status: "passed",
      criteria: [{ id: "clock", pass: true }],
    });
  });

  it("labels a regraded failure the way the run did", async () => {
    const judge = vi.fn<EvalJudge>(async () => ({ pass: false, reason: "no" }));
    const issue = "The offline sandbox refused a shell command.";
    expect(
      await regradeTrial(scenario, trial(1, { harnessIssues: [issue] }), judge, 1000),
    ).toMatchObject({ status: "failed", category: "harness", reason: issue });
  });

  it("leaves the trial incomplete when the judge fails", async () => {
    const judge = vi.fn<EvalJudge>(async () => {
      throw new Error("judge down");
    });
    expect(await regradeTrial(scenario, trial(1), judge, 1000)).toMatchObject({
      status: "failed",
      category: "incomplete",
      reason: "Judge unavailable: judge down",
    });
  });
});
