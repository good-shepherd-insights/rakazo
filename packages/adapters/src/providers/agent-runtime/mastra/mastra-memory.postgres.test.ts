import { randomUUID } from "node:crypto";
import { Memory } from "@mastra/memory";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { asSystem, clearThread, createDb, documentSealer, runAsTenant } from "@rakazo/db";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { afterAll, describe, expect, it } from "vitest";
import { migrateAgentMemory } from "./mastra-memory-setup.js";
import { agentStorage, MastraAgentRuntime, memoryResource, ofBot } from "./mastra-runtime.js";

const agentMemory = (storage: ReturnType<typeof agentStorage>) => new Memory({ storage });

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const stream = (parts: unknown[]) => ({ stream: convertArrayToReadableStream(parts as never) });
const textReply = (text: string) =>
  stream([
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ]);
const endpoint = {
  provider: "test",
  modelId: "m",
  protocol: "chat-completions",
  baseUrl: "http://127.0.0.1:1",
  headers: {},
  model: {
    ...{ id: "m", name: "m", api: "openai-completions", provider: "test", reasoning: false },
    ...{ baseUrl: "http://127.0.0.1:1", input: ["text"], contextWindow: 128_000, maxTokens: 4096 },
  },
};

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("Mastra memory row policies", () => {
  const db = url ? createDb(url, { encryptContent: true }) : undefined;
  afterAll(async () => {
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  /** Each Mastra table with whether the app role may use it, its row security and policy count. */
  const tableAccess = async (owner: ReturnType<typeof createDb>) =>
    owner.prisma.$queryRaw<
      { table: string; granted: boolean; secured: boolean; policies: number }[]
    >`
      SELECT c.relname AS table,
        has_table_privilege('rakazo_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS granted,
        c.relrowsecurity AS secured,
        (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'mastra' AND p.tablename = c.relname) AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'mastra' AND c.relkind = 'r' ORDER BY 1`;

  it("lets the app role reach every Mastra table, each only through its row policies", async () => {
    const owner = createDb(process.env.DATABASE_MIGRATION_URL!);
    try {
      const tables = await tableAccess(owner);
      expect(tables.map((row) => row.table)).toEqual(
        expect.arrayContaining([
          "mastra_threads",
          "mastra_workflow_runs",
          "mastra_workflow_snapshot",
        ]),
      );
      expect(tables.filter((row) => !row.granted || !row.secured || row.policies < 2)).toEqual([]);
    } finally {
      await owner.prisma.$disconnect();
      await owner.pool.end();
    }
  });

  it("covers a table Mastra adds at the next migrate, and stops on one it cannot place", async () => {
    const ownerUrl = process.env.DATABASE_MIGRATION_URL!;
    const owner = createDb(ownerUrl);
    try {
      await owner.pool.query(`CREATE TABLE mastra.mastra_added (id text, "resourceId" text)`);
      await migrateAgentMemory(ownerUrl);
      expect((await tableAccess(owner)).find((row) => row.table === "mastra_added")).toEqual({
        table: "mastra_added",
        granted: true,
        secured: true,
        policies: 2,
      });
      await owner.pool.query("CREATE TABLE mastra.mastra_unplaced (id text)");
      await expect(migrateAgentMemory(ownerUrl)).rejects.toThrow("mastra.mastra_unplaced");
    } finally {
      await owner.pool.query("DROP TABLE IF EXISTS mastra.mastra_added, mastra.mastra_unplaced");
      await owner.prisma.$disconnect();
      await owner.pool.end();
    }
  });

  it("keeps one Space's memory from another Space, for reads and writes", async () => {
    const memory = agentMemory(agentStorage(db!.pool));
    const [spaceA, spaceB] = [randomUUID(), randomUUID()];
    const tenant = (spaceId: string) => ({ spaceId, userId: randomUUID() });
    const resourceId = memoryResource(spaceA);
    const threadId = randomUUID();
    const thread = {
      id: threadId,
      resourceId,
      title: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const message = {
      id: randomUUID(),
      threadId,
      resourceId,
      role: "user" as const,
      createdAt: new Date(),
      content: { format: 2 as const, parts: [{ type: "text" as const, text: "space A only" }] },
    };
    await runAsTenant(tenant(spaceA), async () => {
      await memory.saveThread({ thread });
      await memory.saveMessages({ messages: [message] });
    });
    const recallIn = (spaceId: string) =>
      runAsTenant(tenant(spaceId), async () =>
        (await memory.recall({ threadId, resourceId, perPage: false })).messages.map(
          (stored) => stored.id,
        ),
      );
    expect(await recallIn(spaceA)).toEqual([message.id]);
    // Another Space sees neither the thread nor its messages.
    await expect(recallIn(spaceB)).rejects.toThrow("No thread found");
    await expect(
      runAsTenant(tenant(spaceB), () => memory.getThreadById({ threadId })),
    ).resolves.toBeNull();
    // The policy applies to writes as well (FOR ALL: its USING also checks new rows), so another
    // Space can neither write into the first Space's resource nor take over its thread.
    await expect(
      runAsTenant(tenant(spaceB), () =>
        memory.saveThread({ thread: { ...thread, id: randomUUID() } }),
      ),
    ).rejects.toThrow();
    await expect(
      runAsTenant(tenant(spaceB), () =>
        memory.saveMessages({ messages: [{ ...message, id: randomUUID() }] }),
      ),
    ).rejects.toThrow();
  });

  /** A Space with a bot and its chat, as the app stores them. */
  async function seedChat() {
    const prisma = asSystem(db!.prisma);
    const id = randomUUID();
    await prisma.user.create({ data: { id, name: "Memory", email: `${id}@rakazo.test` } });
    await prisma.organization.create({
      data: { id, name: "Memory", slug: id, createdAt: new Date() },
    });
    await prisma.space.create({ data: { id, organizationId: id, name: "Memory" } });
    const bot = await prisma.bot.create({
      data: {
        spaceId: id,
        userId: id,
        name: "b",
        color: "ink",
        thread: { create: { spaceId: id, userId: id } },
      },
      include: { thread: true },
    });
    return { prisma, spaceId: id, userId: id, botId: bot.id, threadId: bot.thread!.id };
  }

  /** Runs one turn on the app's pool in the chat's Space; returns what the model was sent. */
  async function turn(
    chat: Awaited<ReturnType<typeof seedChat>>,
    replies: ReturnType<typeof stream>[],
    overrides: Partial<AgentRunRequest>,
    window: { contextWindow: number; maxTokens: number } = endpoint.model,
  ) {
    const model = new MockLanguageModelV4({ doStream: replies as never });
    const runtime = new MastraAgentRuntime({
      resolveModel: async () =>
        ({
          ...endpoint,
          model: { ...endpoint.model, ...window },
          languageModel: () => model,
        }) as never,
      ...{ pool: db!.pool, sealer: documentSealer(db!.prisma) },
    });
    // Mastra's run ids start with the app run's, under which its run records are kept.
    const { spaceId, botId, threadId, userId } = chat;
    const task = await chat.prisma.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "x", status: "running" },
    });
    const run = await chat.prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId,
        taskId: task.id,
        status: "running",
        trigger: "user",
      },
    });
    const request = {
      ...{ botId: chat.botId, threadId: chat.threadId, runId: run.id, instructions: "x" },
      conversation: true,
      ...{ tools: [], history: [], model: { provider: "test", id: "m" } },
      ...overrides,
    } as AgentRunRequest;
    await runAsTenant({ spaceId: chat.spaceId, userId: chat.userId }, async () => {
      for await (const event of runtime.run(request, chat)) void event;
    });
    return model.doStreamCalls.map((call) => JSON.stringify(call.prompt));
  }

  it("recalls the whole conversation that fits the model, dropping the oldest that does not", async () => {
    const chat = await seedChat();
    const memory = agentMemory(agentStorage(db!.pool));
    const resourceId = memoryResource(chat.spaceId);
    const threadId = ofBot(chat.threadId, chat.botId, chat.userId);
    const earlier = Array.from({ length: 30 }, (_, n) => ({
      id: randomUUID(),
      threadId,
      resourceId,
      role: n % 2 ? ("assistant" as const) : ("user" as const),
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
      content: {
        format: 2 as const,
        parts: [
          {
            type: "text" as const,
            text: `msg-${String(n).padStart(2, "0")} ${"word ".repeat(40)}`,
          },
        ],
      },
    }));
    await runAsTenant({ spaceId: chat.spaceId, userId: chat.userId }, async () => {
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: "",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      await memory.saveMessages({ messages: earlier });
    });
    const [wide] = await turn(chat, [textReply("ok")], { prompt: "next" });
    expect(wide).toContain("msg-00");
    expect(wide).toContain("msg-29");
    const [narrow] = await turn(
      chat,
      [textReply("ok")],
      { prompt: "again" },
      {
        contextWindow: 1_500,
        maxTokens: 1_000,
      },
    );
    expect(narrow).toContain("again");
    expect(narrow).toContain("msg-29");
    expect(narrow).not.toContain("msg-00");
  });

  it("keeps each person's memory of a shared chat apart and cleaned, and forgets all with the chat", async () => {
    const chat = await seedChat();
    const other = randomUUID();
    await chat.prisma.user.create({
      data: { id: other, name: "B", email: `${other}@rakazo.test` },
    });
    const lookup = stream([
      { type: "tool-call", toolCallId: "call-lookup", toolName: "lookup", input: "{}" },
      { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
    ]);
    const tools = [{ name: "lookup", description: "lookup", inputSchema: { type: "object" } }];
    await turn(chat, [lookup, textReply("found it")], {
      ...{ tools, secrets: ["sekrit-123"], prompt: "look it up" },
      executeTool: async () => "A-ONLY-RESULT token sekrit-123",
    } as Partial<AgentRunRequest>);
    const rows = async () =>
      asSystem(db!.prisma).$queryRaw<{ thread: string; content: string }[]>`
        SELECT thread_id AS thread, content::text FROM mastra.mastra_messages
        WHERE thread_id LIKE ${`${chat.threadId}:%`}`;
    const kept = await rows();
    expect(new Set(kept.map(({ thread }) => thread))).toEqual(
      new Set([ofBot(chat.threadId, chat.botId, chat.userId)]),
    );
    expect(kept.map(({ content }) => content).join()).toContain("A-ONLY-RESULT");
    expect(kept.map(({ content }) => content).join()).not.toContain("sekrit-123");
    const [sent] = await turn({ ...chat, userId: other }, [textReply("ok")], { prompt: "next" });
    expect(sent).toContain("next");
    expect(sent).not.toContain("A-ONLY-RESULT");
    expect(new Set((await rows()).map(({ thread }) => thread)).size).toBe(2);
    await chat.prisma.thread.delete({ where: { id: chat.threadId } });
    expect(await rows()).toEqual([]);
    const threads = await asSystem(db!.prisma).$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM mastra.mastra_threads WHERE id LIKE ${`${chat.threadId}%`}`;
    expect(threads[0]!.n).toBe(0n);
  });

  /** Pauses a turn at a question; returns the pause the app keeps. */
  async function pauseAtQuestion(
    chat: Awaited<ReturnType<typeof seedChat>>,
    sourceMessageId?: string,
    conversation = true,
  ) {
    let checkpoint: string | undefined;
    const ask = {
      conversation,
      tools: [{ name: "ask_user", description: "Ask", inputSchema: { type: "object" } }],
      onCheckpoint: async (capture: () => string) => {
        checkpoint = capture();
      },
    } as Partial<AgentRunRequest>;
    const question = '{"question":"Which one?","options":["A","B"]}';
    await turn(
      chat,
      [
        stream([
          { type: "tool-call", toolCallId: "q1", toolName: "ask_user", input: question },
          { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
        ]),
      ],
      { ...ask, prompt: "pick for me", ...(sourceMessageId && { sourceMessageId }) },
    );
    return { ask, checkpoint: checkpoint! };
  }

  it("pauses at a question in one process and resumes with the answer in another", async () => {
    const chat = await seedChat();
    const { ask, checkpoint } = await pauseAtQuestion(chat);
    // `turn` builds a fresh runtime: the resumed run has only what the database kept.
    const [sent] = await turn(chat, [textReply("Going with B.")], {
      ...ask,
      prompt: "B",
      turnCheckpoint: checkpoint,
      resumeToolResult: { content: [{ type: "text", text: "B" }] },
    });
    expect(sent).toContain("pick for me");
    expect(sent).toMatch(/"q1"[\s\S]*"B"/);
  });

  it("keeps a paused run's state sealed, with only what Mastra's queries read beside it", async () => {
    const chat = await seedChat();
    await pauseAtQuestion(chat);
    const run = await chat.prisma.run.findFirstOrThrow({ where: { threadId: chat.threadId } });
    const rows = await asSystem(db!.prisma).$queryRaw<{ snapshot: string; status: string }[]>`
      SELECT snapshot::text, snapshot->>'status' AS status FROM mastra.mastra_workflow_snapshot
      WHERE starts_with(run_id, ${run.id})`;
    expect(rows.map(({ status }) => status)).toEqual(["suspended", "suspended"]);
    for (const { snapshot } of rows) {
      expect(snapshot).not.toMatch(/pick for me|Which one\?|"instructions"|ask_user/);
    }
  });

  it("keeps a paused run's records in its Space", async () => {
    const chat = await seedChat();
    await pauseAtQuestion(chat);
    const visible = (spaceId: string) =>
      runAsTenant(
        { spaceId, userId: chat.userId },
        () =>
          db!.prisma.$queryRaw<{ n: number }[]>`
          SELECT (SELECT count(*) FROM mastra.mastra_workflow_snapshot)
            + (SELECT count(*) FROM mastra.mastra_workflow_runs)
            + (SELECT count(*) FROM mastra.mastra_workflow_run_owners)::int AS n`,
      );
    expect(Number((await visible(chat.spaceId))[0]!.n)).toBeGreaterThan(0);
    expect(Number((await visible(randomUUID()))[0]!.n)).toBe(0);
  });

  it("keeps a Space whose id holds a pattern character from another Space's memory", async () => {
    const memory = agentMemory(agentStorage(db!.pool));
    const id = randomUUID().slice(1);
    const [owner, other] = [`x${id}`, `_${id}`];
    const threadId = randomUUID();
    const resourceId = memoryResource(owner);
    const now = new Date();
    await runAsTenant({ spaceId: owner, userId: randomUUID() }, () =>
      memory.saveThread({
        thread: { id: threadId, resourceId, title: "", createdAt: now, updatedAt: now },
      }),
    );
    await expect(
      runAsTenant({ spaceId: other, userId: randomUUID() }, () =>
        memory.getThreadById({ threadId }),
      ),
    ).resolves.toBeNull();
  });

  /** What Mastra keeps of a chat: its memory's text, and its runs' paused state, claims and fences. */
  async function keptOf(chat: Awaited<ReturnType<typeof seedChat>>) {
    const owner = asSystem(db!.prisma);
    const runs = await owner.run.findMany({
      where: { threadId: chat.threadId },
      select: { id: true },
    });
    const ofRun = (column: string) =>
      `substring(${column} FROM '([^:]+):[0-9a-f-]{36}$') = ANY($1)`;
    const count = async (table: string, column: string) => {
      const [row] = await owner.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM mastra.${table} WHERE ${ofRun(column)}`,
        runs.map((run) => run.id),
      );
      return row!.n;
    };
    const memory = await owner.$queryRaw<{ content: string }[]>`
      SELECT content::text FROM mastra.mastra_messages WHERE starts_with(thread_id, ${`${chat.threadId}:`})`;
    return {
      memory: memory.map((row) => row.content).join(),
      runRecords:
        (await count("mastra_workflow_snapshot", "run_id")) +
        (await count("mastra_workflow_runs", "run_id")) +
        (await count("mastra_workflow_run_owners", '"runId"')) +
        (await count("mastra_memory_run_fences", '"runId"')),
    };
  }

  /** A message of the chat, the run's reply when given one. */
  const postMessage = (chat: Awaited<ReturnType<typeof seedChat>>, seq: number, runId?: string) =>
    chat.prisma.message.create({
      data: {
        threadId: chat.threadId,
        seq,
        role: runId ? "assistant" : "user",
        blocks: [],
        ...(runId && { runId, botId: chat.botId }),
      },
    });

  it("forgets what a run kept when its message is deleted, and keeps the other runs'", async () => {
    const chat = await seedChat();
    const runs = [];
    for (const prompt of ["first-turn", "second-turn"]) {
      await turn(chat, [textReply(`${prompt}-reply`)], { prompt });
      const run = await chat.prisma.run.findFirstOrThrow({
        where: { threadId: chat.threadId },
        orderBy: { createdAt: "desc" },
      });
      runs.push(await postMessage(chat, runs.length, run.id));
    }
    expect((await keptOf(chat)).memory).toContain("first-turn-reply");
    await chat.prisma.message.delete({ where: { id: runs[0]!.id } });
    const { memory } = await keptOf(chat);
    expect(memory).not.toMatch(/first-turn/);
    expect(memory).toContain("second-turn");
    expect(memory).toContain("second-turn-reply");
  });

  it("forgets a cleared chat's memory and its paused runs' state, claims and fences", async () => {
    const chat = await seedChat();
    await postMessage(chat, 0);
    await pauseAtQuestion(chat);
    const before = await keptOf(chat);
    expect(before.memory).toContain("pick for me");
    expect(before.runRecords).toBeGreaterThan(0);
    await runAsTenant(chat, () => clearThread(db!.prisma, chat));
    expect(await keptOf(chat)).toEqual({ memory: "", runRecords: 0 });
    const threads = await asSystem(db!.prisma).$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM mastra.mastra_threads WHERE starts_with(id, ${`${chat.threadId}:`})`;
    expect(threads[0]!.n).toBe(0n);
  });

  it("forgets a deleted chat's paused runs: their state, claims and fences", async () => {
    const chat = await seedChat();
    await pauseAtQuestion(chat);
    const runs = await chat.prisma.run.findMany({ where: { threadId: chat.threadId } });
    expect((await keptOf(chat)).runRecords).toBeGreaterThan(0);
    // As a member deletes it: the row policies hide a deleted run's records from the app role.
    await runAsTenant(chat, () => db!.prisma.thread.delete({ where: { id: chat.threadId } }));
    const left = await asSystem(db!.prisma).$queryRawUnsafe<{ n: number }[]>(
      `SELECT ((SELECT count(*) FROM mastra.mastra_workflow_snapshot WHERE starts_with(run_id, $1))
        + (SELECT count(*) FROM mastra.mastra_workflow_runs WHERE starts_with(run_id, $1))
        + (SELECT count(*) FROM mastra.mastra_workflow_run_owners WHERE "runId" LIKE '%' || $1 || '%')
        + (SELECT count(*) FROM mastra.mastra_memory_run_fences WHERE "runId" LIKE '%' || $1 || '%'))::int AS n`,
      runs[0]!.id,
    );
    expect(left[0]!.n).toBe(0);
  });

  it("resumes a paused run without memory in another process", async () => {
    const chat = await seedChat();
    const { ask, checkpoint } = await pauseAtQuestion(chat, undefined, false);
    const [sent] = await turn(chat, [textReply("Going with B.")], {
      ...ask,
      prompt: "B",
      turnCheckpoint: checkpoint,
      resumeToolResult: { content: [{ type: "text", text: "B" }] },
    });
    expect(sent).toContain("pick for me");
    expect(sent).toMatch(/"q1"[\s\S]*"B"/);
  });
});
