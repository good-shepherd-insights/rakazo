import type { AgentRunModel } from "@rakazo/adapter-kit";
import { beforeEach, expect, it, vi } from "vitest";
import type * as AutoReviewModule from "../../approvals/auto-review.js";
import type * as ComputerLifecycleModule from "../../computers/computer-lifecycle.js";
import { PINNED_COMPUTER_MODEL_LOST_RUN_ERROR } from "../../computers/computer-model-settings.js";
import type * as ModelRolesModule from "../../models/model-roles.js";
import type * as ModelSelectionModule from "../../models/model-selection.js";
import { createAgentRuntime } from "../../runtime/agent-runtime-factory.js";
import { computerSelection } from "../../runtime/tools/computer-mode.js";
import type * as RunModelModule from "../turn/run-model.js";
import {
  resolveConnectedModelKey,
  resolveConnectedRunModel,
  resolveModelKey,
} from "../turn/run-model.js";
import { buildTurnCheckpoint } from "../turn/turn-checkpoint.js";
import { createRunExecutor } from "./executor.js";

vi.mock("../../models/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelSelectionModule>()),
  findConnectedModelCredential: vi.fn(async (_prisma, _secrets, _scope, provider) => ({
    id: "main-account",
    provider,
  })),
}));

vi.mock("../../models/model-roles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelRolesModule>()),
  resolveMemberMainModel: async ({
    prisma,
  }: {
    prisma: { deploymentSettings: { findUnique: () => Promise<{ defaultModelId: string }> } };
  }) => ({
    provider: "openrouter",
    modelId: (await prisma.deploymentSettings.findUnique()).defaultModelId,
    credentialId: "main-account",
    credential: { id: "main-account" },
    thinkingLevel: "high",
  }),
}));

const fake = vi.hoisted(() => ({ unavailable: new Set<string>() }));
vi.mock("../turn/run-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunModelModule>()),
  resolveModelKey: vi.fn(async (_deps, _user, _space, _credential, _provider, id) => {
    if (fake.unavailable.has(id)) throw new Error(`Unavailable model ${id}`);
    return {
      apiKey: "fixture-key",
      connectionId: _credential?.id,
      redact: [],
      acceptsImages: true,
    };
  }),
  resolveConnectedRunModel: vi.fn(
    async (_deps, _scope, provider, id, _register, _required, thinkingLevel, connectionId) => {
      if (fake.unavailable.has(id)) throw new Error(`Unavailable model ${id}`);
      return {
        provider,
        id,
        connectionId,
        thinkingLevel,
        apiKey: "fixture-key",
        acceptsImages: true,
      };
    },
  ),
  resolveConnectedModelKey: vi.fn(
    async (_deps, _scope, _provider, id, _register, _required, connectionId) => {
      if (fake.unavailable.has(id)) throw new Error(`Unavailable model ${id}`);
      return {
        credential: { id: connectionId },
        resolved: { apiKey: "fixture-key", redact: [], acceptsImages: true },
      };
    },
  ),
}));

vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ComputerLifecycleModule>()),
  acquireComputerExecutionLease: async () => null,
  waitForRunComputerLease: async () => null,
  holdComputerExecutionLeaseForTakeover: async () => true,
  acquireDedicatedScreenLeaseFence: async (
    _prisma: unknown,
    input: { computerId: string; botId: string; runId: string },
  ) => ({ ...input, fence: 7 }),
  provisionComputer: async () => ({ id: "computer-1", kind: "desktop" }),
}));

/** The runtime the run resumes on, which a paused turn that cannot resume never reaches. */
const runtime = await createAgentRuntime("mastra");

vi.mock("../../approvals/auto-review.js", async (importOriginal) => ({
  ...(await importOriginal<typeof AutoReviewModule>()),
  resolveAutoReviewChecker: () => ({ provider: "scripted", model: "checker" }),
  isAutoReviewCheckerConfigured: () => true,
  runAutoReviewJudge: vi.fn(),
}));

type Effect = {
  id: string;
  spaceId: string;
  runId?: string;
  kind: string;
  idempotencyKey: string;
  status: string;
  request: unknown;
  result?: unknown;
  reviewDecision?: string;
};

function fixture(runId = "run-1") {
  const effects: Effect[] = [];
  const artifactRows: Array<{ id: string; name: string; mimeType: string; size: number }> = [];
  const artifactPut = vi.fn();
  const messageCreate = vi.fn(async ({ data }: { data: unknown }) => ({
    id: "message-1",
    ...(data as object),
  }));
  const run = {
    id: runId,
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued",
    trigger: "user",
    leaseFence: 0,
  };
  const externalEffect = {
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: { idempotencyKey: string };
        create: Omit<Effect, "id">;
        update: Partial<Effect>;
      }) => {
        const existing = effects.find((effect) => effect.idempotencyKey === where.idempotencyKey);
        if (existing) Object.assign(existing, update);
        else effects.push({ ...create, id: `effect-${effects.length + 1}` });
      },
    ),
    deleteMany: vi.fn(async () => ({ count: 0 })),
    findFirst: vi.fn(
      async ({
        where,
      }: {
        where: { runId?: string; kind?: string; request?: { equals: string } };
      }) =>
        effects.find(
          (effect) =>
            (!where.runId || effect.runId === where.runId) &&
            (!where.kind || effect.kind === where.kind) &&
            (!where.request ||
              (effect.request as { executionId?: string }).executionId === where.request.equals),
        ) ?? null,
    ),
    findMany: vi.fn(
      async ({
        where,
      }: {
        where?: { id?: string; spaceId?: string; runId?: string; status?: string; kind?: string };
      } = {}) =>
        effects.filter((effect) => {
          if (where?.status && effect.status !== where.status) return false;
          if (where?.kind && effect.kind !== where.kind) return false;
          if (where?.spaceId && effect.spaceId !== where.spaceId) return false;
          if (where?.runId && effect.runId && effect.runId !== where.runId) return false;
          if (where?.id && effect.id !== where.id) return false;
          return true;
        }),
    ),
    findUnique: vi.fn(
      async ({ where }: { where: { id?: string; idempotencyKey?: string } }) =>
        effects.find((effect) =>
          where.id ? effect.id === where.id : effect.idempotencyKey === where.idempotencyKey,
        ) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Omit<Effect, "id"> }) => {
      const effect = { ...data, id: `effect-${effects.length + 1}` };
      effects.push(effect);
      return { ...effect };
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Effect> }) => {
      Object.assign(effects.find((effect) => effect.id === where.id)!, data);
    }),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { id: string; status?: string | { not: string } };
        data: Partial<Effect>;
      }) => {
        const effect = effects.find(
          (effect) =>
            effect.id === where.id &&
            (!where.status ||
              (typeof where.status === "string"
                ? effect.status === where.status
                : effect.status !== where.status.not)),
        );
        if (!effect) return { count: 0 };
        Object.assign(effect, data);
        return { count: 1 };
      },
    ),
  };
  const choice = { modelId: "main-a" };
  const prisma = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    space: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 0),
    spaceMember: { findUnique: async () => ({ id: "member-1" }) },
    usageRecord: {
      createMany: vi.fn(async (_input: { data: Array<{ model: string }> }) => ({ count: 1 })),
    },
    user: { findUnique: vi.fn(async () => null) },
    run: {
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async () => run),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    chatGroup: { findMany: vi.fn(async () => []) },
    bot: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        name: "Assistant",
        title: "Assistant",
        description: "Test assistant",
        modelProvider: "openrouter",
        modelId: choice.modelId,
        computerId: "computer-1",
        computer: { id: "computer-1", scope: "dedicated" },
      })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: "attempt-1" })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: {
      findUniqueOrThrow: vi.fn(async () => ({ id: run.threadId, groupId: null })),
      update: vi.fn(async () => ({ nextMessageSeq: 2, nextEventSeq: 2 })),
    },
    steeringMessage: {
      findMany: vi.fn(async () => []),
    },
    message: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      create: messageCreate,
    },
    event: { create: vi.fn(async () => ({ seq: 1 })) },
    artifact: {
      findFirst: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          artifactRows.find((row) => row.id === where.id) ?? null,
      ),
    },
    task: {
      findUniqueOrThrow: vi.fn(async () => ({ id: run.taskId, prompt: "Update shared state" })),
    },
    connection: { findMany: vi.fn(async () => []) },
    userModelPreference: { findFirst: vi.fn(async () => null) },
    userModelRoleChoice: {
      findMany: vi.fn(async ({ where }: { where: { role?: string } }) =>
        where.role === "computer"
          ? [
              {
                position: 0,
                provider: "anthropic",
                modelId: "computer-c",
                credentialId: "computer-account",
                thinkingLevel: null,
              },
            ]
          : [],
      ),
    },
    userModelCredential: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "openrouter",
        defaultModelId: choice.modelId,
      })),
    },
    taughtSkill: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    computer: {
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    secret: { findMany: vi.fn(async () => []) },
    vaultCredential: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    spaceSettingOverride: { findUnique: async () => null },
    userActionApprovalRule: {
      findMany: vi.fn(async () => [
        { effect: "require_approval", matchKind: "tool", matchValue: "browser_act" },
      ]),
    },
    userActionAutoReviewPreference: { findUnique: vi.fn(async () => ({ enabled: false })) },
    externalEffect,
  };
  const pauseRunForInput = vi.fn(async () => {
    run.status = "waiting_input";
    return true;
  });
  const pauseRunForTakeover = vi.fn(async () => {
    run.status = "waiting_takeover";
    return true;
  });
  const finalizeRun = vi.fn(async () => ({ continuationRunId: null }));
  const runtimeRun = vi.fn(runtime.run.bind(runtime));
  const browserAct = vi.fn(async () => ({ ok: true }));
  const browserPage = { available: true };
  const shutdown = new AbortController();
  const executor = createRunExecutor({
    shutdownSignal: shutdown.signal,
    deploymentModelKey: "fixture-model-key",
    prisma: {
      ...prisma,
      $transaction: async (work: (tx: typeof prisma) => Promise<unknown>) => work(prisma),
    },
    artifacts: { put: artifactPut, get: vi.fn() },
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run: runtimeRun },
    connector: {
      discoverTools: async () => [],
      resolveCall: async () => undefined,
      execute: async function* () {},
    },
    sandbox: {
      describe: () => ({ capabilities: { graphical: true } }),
      releaseScreen: vi.fn(async () => undefined),
    },
    browser: {
      describe: () => ({ capabilities: { page: browserPage.available } }),
      act: browserAct,
    },
    memory: { read: async () => ({ documents: [] }) },
    memoryProviders: { resolve: async () => null },
    events: {
      claimSteering: vi.fn(async () => []),
      append: vi.fn(async () => undefined),
      notify: vi.fn(async () => undefined),
      pauseRunForInput,
      pauseRunForTakeover,
      finalizeRun,
    },
    jobs: { enqueue: vi.fn(async () => undefined) },
    secrets: [],
  } as unknown as Parameters<typeof createRunExecutor>[0]);

  return {
    effects,
    choice,
    browserAct,
    browserPage,
    runtimeRun,
    finalizeRun,
    pauseRunForTakeover,
    prisma,
    shutdown,
    async run() {
      run.status = "queued";
      await executor.continueRun(run.id, "worker-1");
    },
  };
}

const mainA: AgentRunModel = {
  provider: "openrouter",
  id: "main-a",
  connectionId: "main-account",
  thinkingLevel: "high",
};
const computerC: AgentRunModel = {
  provider: "anthropic",
  id: "computer-c",
  connectionId: "computer-account",
};

/** A run paused in computer mode on A and C, at an approved browser action. */
function paused() {
  const f = fixture();
  const checkpoint = buildTurnCheckpoint({
    pendingToolCallId: "click",
    toolCallCount: 2,
    provider: mainA.provider,
    modelId: mainA.id,
    systemPrompt: "Assistant",
    representedHistoryIds: new Set(),
  });
  const computerMode = {
    version: 1 as const,
    mode: "computer" as const,
    main: computerSelection(mainA),
    computer: computerSelection(computerC),
  };
  const saved = { ...checkpoint, computerMode, runtimeRunId: "run-1:paused" };
  f.effects.push({
    id: "effect-checkpoint",
    spaceId: "space-1",
    runId: "run-1",
    kind: "runtime_checkpoint",
    status: "runtime_checkpoint",
    idempotencyKey: JSON.stringify(["runtime_checkpoint", "run-1"]),
    request: {},
    result: JSON.stringify(saved),
  });
  f.effects.push({
    id: "effect-click",
    spaceId: "space-1",
    runId: "run-1",
    kind: "browser_act",
    idempotencyKey: "browser_act:click",
    status: "approved",
    request: { actions: [{ kind: "click", ref: "button-1" }] },
  });
  // The person's main model changed to B while the turn waited.
  f.choice.modelId = "main-b";
  return f;
}

beforeEach(() => {
  fake.unavailable.clear();
  vi.mocked(resolveModelKey).mockClear();
  vi.mocked(resolveConnectedModelKey).mockClear();
  vi.mocked(resolveConnectedRunModel).mockClear();
});

it.each([
  { provider: "google" },
  { id: "other-model" },
  { connectionId: "other-account" },
  {
    oauth: {
      credential: { type: "oauth" as const, access: "fixture", refresh: "fixture", expires: 1 },
    },
  },
])(
  "fails the run once for mismatched saved credentials %j without consulting current B",
  async (override) => {
    const f = paused();
    vi.mocked(resolveConnectedRunModel).mockResolvedValueOnce({
      ...mainA,
      apiKey: "fixture-key",
      ...override,
    } as never);
    await f.run();
    expect(f.finalizeRun).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: PINNED_COMPUTER_MODEL_LOST_RUN_ERROR }),
    );
    expect(resolveModelKey).not.toHaveBeenCalled();
    expect(f.runtimeRun).not.toHaveBeenCalled();
    expect(f.browserAct).not.toHaveBeenCalled();
  },
);

it.each(["main-a", "computer-c"])(
  "fails closed when saved %s is unavailable even though current B is valid",
  async (id) => {
    const f = paused();
    fake.unavailable.add(id);
    await expect(f.run()).rejects.toMatchObject({ cause: { message: `Unavailable model ${id}` } });
    expect(vi.mocked(resolveModelKey).mock.calls.some((call) => call[5] === "main-b")).toBe(false);
    expect(f.runtimeRun).not.toHaveBeenCalled();
    expect(f.browserAct).not.toHaveBeenCalled();
  },
);
