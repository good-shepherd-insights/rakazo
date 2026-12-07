import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const adapters = fileURLToPath(new URL("../../../", import.meta.url));
const source = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/**
 * What Mastra's sign-ins load: the session, each provider's steps, the store that renews them for
 * runs, the judge and voice, and code-sdk's signing.
 */
const ENTRIES = [
  source("./model-sign-ins.ts"),
  source("./sign-in-refresh.ts"),
  source("../../providers/model/model-providers.ts"),
  // The sign-ins load these on first use.
  "@mastra/code-sdk/auth/device-code",
  "@mastra/code-sdk/auth/providers/anthropic",
  "@mastra/code-sdk/auth/providers/github-copilot",
  "@mastra/code-sdk/auth/providers/openai-codex",
  "@mastra/code-sdk/auth/providers/xai",
  "@mastra/code-sdk/providers/claude-max",
  "@mastra/code-sdk/providers/github-copilot",
  "@mastra/code-sdk/providers/openai-codex",
  "@mastra/code-sdk/providers/xai",
];

/** Packages that must never load for a sign-in: code-sdk's browser and embeddings. */
const NEVER_LOADED =
  /\/node_modules\/(?:onnxruntime-node\/|agent-browser\/|@browserbasehq\/stagehand\/)/;
const MEMORY = /\/node_modules\/@mastra\/memory\//;

/** Records every module specifier resolved while the entries load, in a fresh Node process. */
const RECORDER = `
import { registerHooks } from "node:module";
const resolved = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    resolved.push({ specifier, url: result.url, parent: context.parentURL ?? "" });
    return result;
  },
});
for (const entry of JSON.parse(process.env.ENTRIES)) await import(entry);
process.stdout.write(JSON.stringify(resolved));
`;

describe("Mastra's sign-in path", () => {
  it("loads none of code-sdk's browser, memory and embedding packages", async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", RECORDER],
      { cwd: adapters, env: { ...process.env, ENTRIES: JSON.stringify(ENTRIES) } },
    );
    const resolved: { specifier: string; url: string; parent: string }[] = JSON.parse(stdout);
    expect(resolved.map(({ specifier }) => specifier)).toContain("@mastra/code-sdk/providers/xai");
    expect(
      resolved.filter(
        ({ specifier, url }) => NEVER_LOADED.test(url) || specifier === "@mastra/code-sdk",
      ),
    ).toEqual([]);
    // Claude Pro/Max shaping (code-sdk's claude-max) reads two prompt names from
    // @mastra/memory/processors, which the Mastra runtime already loads; nothing else reaches it.
    expect(
      resolved.filter(
        ({ url, parent }) =>
          MEMORY.test(url) && !MEMORY.test(parent) && !parent.endsWith("/providers/claude-max.js"),
      ),
    ).toEqual([]);
    // ws (under @mastra/core) loads bufferutil's prebuilt binary wherever it is installed, so
    // only ws may reach it.
    expect(
      resolved
        .filter(({ url }) => /\/node_modules\/bufferutil\//.test(url))
        .filter(({ parent }) => !/\/node_modules\/(?:ws|node-gyp-build)\//.test(parent)),
    ).toEqual([]);
  }, 60_000);
});
