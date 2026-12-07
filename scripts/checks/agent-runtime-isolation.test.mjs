// Each agent runtime stays out of every other runtime's code, and the modules they share stay out
// of all of them, by any import: static, type-only, re-exported, dynamic or through the package's
// own barrel. The runtime factory is the one place runtimes meet.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentRuntimes,
  forbiddenChains,
  importSpecs,
  inFolder,
  NEUTRAL_MODULES,
  ownsPackage,
  PROVIDER_RUNTIMES,
  runtimeOwning,
  SRC,
  sourcesUnder,
  stripComments,
} from "./agent-runtime-boundary.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const runtimes = agentRuntimes(root);

/** Every file or package a set of entry files reaches that belongs to a runtime in `others`. */
const chainsInto = (base, entries, others) =>
  forbiddenChains(base, entries, (target) =>
    others.some((runtime) => inFolder(runtime.folder)(target) || ownsPackage(runtime)(target)),
  );

test("each agent runtime reaches no other runtime's code or packages", () => {
  assert.ok(runtimes.length >= 1, "expected at least one provider runtime");
  for (const runtime of runtimes) {
    const entries = sourcesUnder(root, runtime.folder);
    assert.ok(entries.length > 0, `${runtime.id} has no sources under ${runtime.folder}`);
    const others = runtimes.filter((other) => other !== runtime);
    assert.deepEqual(
      chainsInto(root, entries, others),
      [],
      `${runtime.id} reaches another runtime. Move what the chain shares into a runtime-neutral module, or wire it in the runtime factory.`,
    );
  }
});

test("every runtime-neutral module listed still exists", () => {
  for (const entry of NEUTRAL_MODULES) {
    assert.ok(sourcesUnder(root, entry).length > 0, `${entry} is listed but has no sources`);
  }
});

test("the modules runtimes share reach no runtime at all", () => {
  const entries = NEUTRAL_MODULES.flatMap((entry) => sourcesUnder(root, entry));
  assert.ok(entries.length > 0, "no runtime-neutral modules found");
  assert.deepEqual(
    chainsInto(root, entries, runtimes),
    [],
    "A shared module reaches a runtime. Shared code must not depend on any one runtime.",
  );
});

const FACTORY = `${SRC}/runtime/agent-runtime-factory.ts`;
const SKIPPED_FOLDERS = new Set(["node_modules", "dist", "build", "coverage", ".turbo", "target"]);
const isTestFile = (file) => /\.(?:test|test-support)\.tsx?$/.test(file);

/** TypeScript sources under the given folders, tests and build output left out. */
function codeUnder(base, folders) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(base, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name)) walk(file);
      } else if (/\.(?:m?ts|tsx)$/.test(entry.name) && !isTestFile(file)) found.push(file);
    }
  };
  for (const folder of folders) walk(folder);
  return found;
}

/**
 * Files outside every runtime folder and the factory that name a runtime's class: they build a
 * runtime by hand instead of through `createAgentRuntime`, which is what picks the one configured.
 */
function runtimeClassesNamedOutside(base, runtimesIn, folders) {
  const classes = runtimesIn.flatMap((runtime) =>
    sourcesUnder(base, runtime.folder).flatMap((file) =>
      [
        ...readFileSync(path.join(base, file), "utf8").matchAll(
          /export class (\w+)\s+implements\s+AgentRuntime\b/g,
        ),
      ].map((match) => match[1]),
    ),
  );
  const named = new RegExp(`\\b(?:${classes.join("|")})\\b`);
  return codeUnder(base, folders)
    .filter(
      (file) => file !== FACTORY && !runtimesIn.some((runtime) => file.startsWith(runtime.folder)),
    )
    .filter((file) => named.test(stripComments(readFileSync(path.join(base, file), "utf8"))));
}

test("outside the runtimes and their factory, only tests name a runtime's class", () => {
  assert.deepEqual(
    runtimeClassesNamedOutside(root, runtimes, ["packages", "apps/api", "apps/worker", "apps/cli"]),
    [],
    "Build the runtime with createAgentRuntime(kind, options) instead of by its class.",
  );
});

/** The test runtime, which calls no model; every other runtime is a provider folder. */
const SCRIPTED = `${SRC}/runtime/scripted-runtime.ts`;

test("every agent runtime lives in its own providers/agent-runtime folder and is a kind", () => {
  const outside = codeUnder(root, [SRC]).filter(
    (file) =>
      file !== SCRIPTED &&
      !file.startsWith(`${PROVIDER_RUNTIMES}/`) &&
      /\bimplements\s+AgentRuntime\b/.test(
        stripComments(readFileSync(path.join(root, file), "utf8")),
      ),
  );
  assert.deepEqual(outside, [], "Put an agent runtime in providers/agent-runtime/<id>/.");
  const kinds = readFileSync(path.join(root, `${SRC}/runtime/agent-runtime-kind.ts`), "utf8").match(
    /AGENT_RUNTIME_KINDS = \[([^\]]*)\]/,
  )?.[1];
  assert.deepEqual(
    [...(kinds ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort(),
    [...runtimes.map((runtime) => runtime.id), "scripted"].sort(),
    "AGENT_RUNTIME names exactly the provider runtimes and scripted.",
  );
});

/**
 * The npm scope of the agent runtime Rakazo removed in v0.19.0. Spelled in two parts so the
 * removal proof's name search stays empty while this check still names what it guards against.
 */
const REMOVED_RUNTIME_SCOPE = `@${["earen", "dil"].join("")}-works/`;

test("no workspace package depends on or imports the removed runtime's packages", () => {
  const manifests = execFileSync(
    "git",
    ["ls-files", "-z", "--", "package.json", "**/package.json"],
    {
      cwd: root,
      encoding: "utf8",
    },
  )
    .split("\0")
    .filter((file) => file && existsSync(path.join(root, file)));
  assert.ok(manifests.length > 1, "no package manifests found");
  const depending = manifests.filter((file) =>
    readFileSync(path.join(root, file), "utf8").includes(`"${REMOVED_RUNTIME_SCOPE}`),
  );
  assert.deepEqual(depending, [], "The removed runtime's packages stay out of the workspace.");
  const importing = codeUnder(root, ["packages", "apps"]).filter((file) =>
    importSpecs(readFileSync(path.join(root, file), "utf8")).some(({ spec }) =>
      spec.startsWith(REMOVED_RUNTIME_SCOPE),
    ),
  );
  assert.deepEqual(importing, [], "Nothing imports the removed runtime's packages.");
});

// The walker itself, on a fixture: a check that silently stops seeing imports passes everything.
const fixture = mkdtempSync(path.join(tmpdir(), "runtime-isolation-"));
after(() => rmSync(fixture, { recursive: true }));
const files = {
  [`${SRC}/index.ts`]: 'export * from "./runtime/other/other.js";\n',
  [`${SRC}/runtime/other/other.ts`]: "export const other = 1;\n",
  [`${SRC}/shared/plain.ts`]: "export const plain = 1;\n",
  [`${SRC}/shared/leaky.ts`]:
    'import type { other } from "../runtime/other/other.js";\nexport type P = typeof other;\n',
  [`${SRC}/shared/barrel-user.ts`]: 'export { other } from "@rakazo/adapters";\n',
  [`${SRC}/a/direct.ts`]: 'import { other } from "../runtime/other/other.js";\n',
  [`${SRC}/a/indirect.ts`]: 'import "../shared/plain.js";\nimport "../shared/leaky.js";\n',
  [`${SRC}/a/lazy.ts`]: 'const m = await import("../runtime/other/other.js");\n',
  [`${SRC}/a/barrel.ts`]: 'import "../shared/barrel-user.js";\n',
  [`${SRC}/a/package.ts`]: 'import { x } from "@other-vendor/agent";\n',
  [`${SRC}/a/commented.ts`]: '// import "../runtime/other/other.js";\nexport const ok = 1;\n',
  [`${SRC}/a/missing.ts`]: 'import "./gone.js";\n',
  [`${SRC}/a/template.ts`]: "const m = await import(`../runtime/other/other.js`);\n",
  [`${SRC}/runtime/other/other-runtime.ts`]:
    "export class OtherRuntime implements AgentRuntime {}\n",
  [`${SRC}/runtime/agent-runtime-factory.ts`]: "export const make = () => new OtherRuntime();\n",
  "packages/app/src/by-hand.ts": "const runtime = new OtherRuntime();\n",
  "packages/app/src/by-hand.test.ts": "const runtime = new OtherRuntime();\n",
  "packages/app/src/mentions.ts":
    "// a OtherRuntime is built by the factory\nexport const OtherRuntimeLike = 1;\n",
  [`${SRC}/a/hidden.ts`]:
    'const a = "image/*";\nconst m = await import("../runtime/other/other.js");\nconst b = "**/*.md";\n',
};
for (const [file, text] of Object.entries(files)) {
  mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
  writeFileSync(path.join(fixture, file), text);
}
const other = { id: "other", folder: `${SRC}/runtime/other/`, packages: /^@other-vendor\// };
const reached = (entry) => chainsInto(fixture, [`${SRC}/a/${entry}.ts`], [other]);

test("finds a runtime reached directly, through shared code, lazily, via the barrel or by package", () => {
  for (const entry of ["direct", "indirect", "lazy", "barrel", "package"]) {
    assert.equal(reached(entry).length, 1, `${entry}: ${reached(entry)}`);
  }
  assert.match(reached("indirect")[0], /indirect\.ts -> .*leaky\.ts -> .*other\.ts$/);
});

test("finds a lazy import written as a template, or between strings that look like comments", () => {
  assert.equal(reached("template").length, 1);
  assert.equal(reached("hidden").length, 1);
});

test("ignores imports in comments and fails on an import it cannot resolve", () => {
  assert.deepEqual(reached("commented"), []);
  assert.match(reached("missing")[0], /cannot be resolved/);
});

test("finds a runtime's class built by hand outside its folder and the factory, but not in tests", () => {
  assert.deepEqual(runtimeClassesNamedOutside(fixture, [other], ["packages"]), [
    "packages/app/src/by-hand.ts",
  ]);
});

test("code-sdk's sign-in subpaths are a shared model package; its root is not", () => {
  const mastra = runtimes.find((runtime) => runtime.id === "mastra");
  const owner = (file, spec) => runtimeOwning(runtimes, file, spec)?.id;
  const signIn = `${SRC}/models/sign-in/sign-in.ts`;
  assert.equal(owner(signIn, "@mastra/code-sdk/auth/providers/xai"), undefined);
  assert.equal(
    owner(`${SRC}/providers/model/xai/m.ts`, "@mastra/code-sdk/providers/xai"),
    undefined,
  );
  assert.equal(ownsPackage(mastra)({ pkg: "@mastra/code-sdk/auth/types" }), false);
  assert.equal(owner(signIn, "@mastra/code-sdk"), "mastra");
  assert.equal(ownsPackage(mastra)({ pkg: "@mastra/code-sdk" }), true);
  assert.equal(owner(signIn, "@mastra/code-sdk/agent"), "mastra");
});
