import { afterEach, expect, it, vi } from "vitest";

type Listed = { provider: string; id: string };

/** The listing as a fresh process with this environment builds it. */
async function listed(env: Record<string, string>): Promise<Listed[]> {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { listModelCatalog } = await import("./catalog-listing.js");
  return listModelCatalog();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("lists the host's local models and configured default first", async () => {
  const entries = await listed({
    AGENT_RUNTIME: "mastra",
    RAKAZO_LOCAL_MODELS: "llama-local,qwen-think",
    DEFAULT_MODEL_PROVIDER: "openrouter",
    DEFAULT_MODEL: "someone/newer-than-the-catalog",
  });
  expect(entries.length).toBeGreaterThan(1000);
  expect(entries.filter((entry) => entry.provider === "local")).toHaveLength(2);
  expect(entries[0]?.id).toBe("someone/newer-than-the-catalog");
});

it("narrows to the deployment allowlist", async () => {
  const entries = await listed({
    AGENT_RUNTIME: "mastra",
    RAKAZO_MODEL_PROVIDER_ALLOWLIST: "anthropic,openai-compatible,deepinfra",
  });
  expect(new Set(entries.map((entry) => entry.provider))).toEqual(
    new Set(["anthropic", "openai-compatible", "deepinfra"]),
  );
});

it("leaves out the providers Mastra no longer offers", async () => {
  const entries = await listed({ AGENT_RUNTIME: "mastra" });
  expect(
    entries.some((entry) => entry.provider === "radius" || entry.provider === "typesafe"),
  ).toBe(false);
});
