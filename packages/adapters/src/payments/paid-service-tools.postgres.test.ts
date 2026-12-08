import type { AdapterContext } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { serviceCallFromTool } from "./paid-service-tools.js";
import { FakePaidServiceProvider } from "./paid-services-factory.js";

const context = { signal: new AbortController().signal } as AdapterContext;
const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("paid service usage", () => {
  let db: ReturnType<typeof createDb>, prisma: PrismaClient;
  const fixtures: Array<{ organizationId: string; userId: string }> = [];
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
  });
  afterEach(async () => {
    for (const f of fixtures.splice(0)) {
      await prisma.organization.deleteMany({ where: { id: f.organizationId } });
      await prisma.user.deleteMany({ where: { id: f.userId } });
    }
  });
  afterAll(async () => {
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  async function fixture() {
    const id = `services-${process.pid}-${crypto.randomUUID()}`;
    const organizationId = `${id}-org`,
      userId = `${id}-user`,
      spaceId = `${id}-space`;
    fixtures.push({ organizationId, userId });
    await prisma.user.create({
      data: { id: userId, name: "Services fixture", email: `${id}@example.test` },
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Services fixture",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.member.create({
      data: { id: `${id}-member`, organizationId, userId, role: "owner", createdAt: new Date() },
    });
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Services fixture" } });
    return { organizationId, scope: { userId, spaceId, runId: `${id}-run`, botId: `${id}-bot` } };
  }

  it("records a call's usage exactly once across a replay", async () => {
    const f = await fixture();
    const provider = new FakePaidServiceProvider();
    const deps = { prisma, provider };
    const args = {
      service: "people.email",
      query: { full_name: "Ada", domain: "example.test" },
      max_cost_usd: 0.05,
    };
    await serviceCallFromTool(deps, f.scope, args, "effect-1", context);
    await serviceCallFromTool(deps, f.scope, args, "effect-1", context);
    const usage = await prisma.usageRecord.findMany({ where: { spaceId: f.scope.spaceId } });
    expect(usage).toEqual([
      expect.objectContaining({ provider: "services", model: "people.email" }),
    ]);
  });
});
