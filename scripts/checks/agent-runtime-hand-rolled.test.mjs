// Code in the Mastra runtime path that does a job itself instead of through a Mastra or AI SDK
// primitive is marked `// hand-rolled: <id>` and has a row in docs/agent-runtime/hand-rolled.md
// saying which primitive was checked, why it is not enough, and whether the user approved it.
// In the Mastra path's files (`include` below), every line of code that is not an
// import or a type sits in a marked region: a `hand-rolled:` region, or a `primitive:` region that
// only wires up the Mastra or AI SDK export it names. A region runs to the next marker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SRC, sourcesUnder, stripComments } from "./agent-runtime-boundary.mjs";

/**
 * Every file only the Mastra path reaches: its runtime, and the model layer it calls models
 * through. Files other code shares with it are left out.
 */
const include = [
  "packages/adapters/src/providers/agent-runtime/mastra/**/*.ts",
  "packages/adapters/src/models/protocols/**/*.ts",
  "packages/adapters/src/models/model-resolver.ts",
  "packages/adapters/src/models/model-provider-folder.ts",
  "packages/adapters/src/models/sign-in/**/*.ts",
  "packages/adapters/src/models/endpoints/**/*.ts",
  "packages/adapters/src/models/transport/**/*.ts",
  "packages/adapters/src/models/catalog/live-catalog.ts",
  "packages/adapters/src/models/catalog/catalog-listing.ts",
  "packages/adapters/src/runtime/tools/tool-names.ts",
  "packages/adapters/src/runtime/tools/use-tool.ts",
  "packages/adapters/src/runtime/acp/acp-connection.ts",
  "packages/adapters/src/providers/model/**/*.ts",
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REGISTRY = "docs/agent-runtime/hand-rolled.md";
const STATUSES = /^(?:Awaiting user approval|Approved by the user \d{4}-\d{2}-\d{2})$/;
const MARKER = /\/\/ (hand-rolled|primitive): (\S+)/;
/** Every hand-rolled comment says this until the owner approves its row. */
const UNAPPROVED = "UNAPPROVED (awaiting owner approval)";
const APPROVED = /^approved/i;
const PRIMITIVE_MODULE = /^(?:@mastra\/|@ai-sdk\/|ai$)/;

/** Registry rows by id: the reason the primitive is not enough, and the row's status. */
function registryRows(markdown) {
  const rows = new Map();
  for (const line of markdown.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (!/^HR-\d+$/.test(cells[1] ?? "")) continue;
    rows.set(cells[1], { why: cells.at(-3) ?? "", status: cells.at(-2) ?? "" });
  }
  return rows;
}

/** `file:line id` for each `hand-rolled:` marker in the given sources. */
function markers(files) {
  return files.flatMap(({ file, text }) =>
    text.split("\n").flatMap((line, index) => {
      const match = line.match(MARKER);
      return match?.[1] === "hand-rolled"
        ? [{ at: `${file}:${index + 1}`, id: match[2], unapproved: line.includes(UNAPPROVED) }]
        : [];
    }),
  );
}

/** Every way the markers and the registry disagree, or a row lacks its reason or status. */
function problems(rows, found) {
  const marked = new Set(found.map((marker) => marker.id));
  return [
    ...found
      .filter((marker) => !rows.has(marker.id))
      .map((marker) => `${marker.at}: ${marker.id} has no row in ${REGISTRY}`),
    ...[...rows.keys()]
      .filter((id) => !marked.has(id))
      .map((id) => `${id}: no code is marked \`// hand-rolled: ${id}\``),
    ...found
      .filter((marker) => rows.has(marker.id) && !APPROVED.test(rows.get(marker.id).status))
      .filter((marker) => !marker.unapproved)
      .map(
        (marker) =>
          `${marker.at}: ${marker.id} is not approved; its comment must say ${UNAPPROVED}`,
      ),
    ...[...rows].filter(([, row]) => !row.why).map(([id]) => `${id}: says no reason`),
    ...[...rows]
      .filter(([, row]) => !STATUSES.test(row.status))
      .map(([id, row]) => `${id}: status "${row.status}" is neither awaiting nor approved`),
  ];
}

/**
 * A deferred load: `const { a } = await import("m")`, or several modules at once through
 * `const [{ a }, { b }] = await Promise.all([import("m"), import("n")])`, to its `;`.
 */
const DEFERRED_LOAD =
  /(?:const|let)\s+([[{][\s\S]*?)=\s*await\s+(?:Promise\.all\(\[)?\s*import\([\s\S]*?\);/g;
const LOADED_MODULE = /import\(\s*["']([^"']+)["']\s*\)/g;

/** The local names a destructuring list binds, `a: b` binding `b`. */
const boundNames = (list) =>
  list
    .split(",")
    .map((name) => name.split(":").at(-1).trim())
    .filter((name) => /^\w+$/.test(name));

/** Each deferred load whose modules are all Mastra or the AI SDK: its span and names. */
function primitiveLoads(code) {
  return [...code.matchAll(DEFERRED_LOAD)].flatMap((match) => {
    const modules = [...match[0].matchAll(LOADED_MODULE)].map((load) => load[1]);
    if (!modules.length || !modules.every((from) => PRIMITIVE_MODULE.test(from))) return [];
    const lists = [...match[1].matchAll(/\{([^}]*)\}/g)].map((list) => list[1]);
    const first = code.slice(0, match.index).split("\n").length;
    const last = first + match[0].split("\n").length - 1;
    return [{ first, last, names: lists.flatMap(boundNames) }];
  });
}

/** Runtime values (not types) a file imports from Mastra or the AI SDK, loaded now or later. */
function primitiveImports(text) {
  const names = new Set();
  for (const [, typeOnly, named, single, from] of text.matchAll(
    /import\s+(type\s+)?(?:\{([^}]*)\}|(\w+))\s+from\s+["']([^"']+)["']/g,
  )) {
    if (typeOnly || !PRIMITIVE_MODULE.test(from)) continue;
    for (const name of named ? named.split(",") : [single]) {
      if (/^\s*type\s/.test(name)) continue;
      names.add(
        name
          .split(/\s+as\s+/)
          .at(-1)
          .trim(),
      );
    }
  }
  for (const load of primitiveLoads(stripComments(text))) {
    for (const name of load.names) names.add(name);
  }
  return names;
}

/**
 * What on a line of a primitive region is our own code rather than plain configuration: a
 * function, a callback, a branch or fallback, a template, or a call to anything but the export.
 */
function ownCode(line, name) {
  const code = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const found = [
    [/=>|\bfunction\b|\basync\b/, "a function"],
    [/\?|&&|\|\|/, "a branch or fallback"],
    [/`/, "a template"],
    [/\bthis\.\w+\(/, "a call to our method"],
  ].find(([pattern]) => pattern.test(code));
  if (found) return found[1];
  const call = [...code.matchAll(/(?<![.\w])(\w+)\s*\(/g)].find(([, callee]) => callee !== name);
  return call ? `a call to ${call[1]}` : undefined;
}

/**
 * Each line of code with what it is: `import`, `type`, `hand-rolled:<id>`, `primitive:<name>` or
 * `unmarked`; and the problems of its primitive regions.
 */
function regions(file, text) {
  const raw = text.split("\n");
  const code = stripComments(text).split("\n");
  const imported = primitiveImports(text);
  const loads = primitiveLoads(stripComments(text));
  const loading = (line) => loads.some((load) => line >= load.first && line <= load.last);
  const lines = [];
  const used = new Map();
  const own = [];
  let region = "unmarked";
  let inImport = false;
  let typeDepth;
  raw.forEach((line, index) => {
    const marker = line.match(MARKER);
    if (marker) {
      region = `${marker[1]}:${marker[2]}`;
      if (marker[1] === "primitive") used.set(`${region}@${index + 1}`, false);
      return;
    }
    const stripped = code[index].trim();
    if (!stripped) return;
    let kind = region;
    if (loading(index + 1)) {
      kind = "import";
    } else if (inImport || /^import\s/.test(stripped)) {
      kind = "import";
      inImport = !/(?:from\s+)?["'][^"']+["'];?$/.test(stripped);
    } else if (typeDepth !== undefined || /^(?:export\s+)?(?:interface|type)\s/.test(stripped)) {
      kind = "type";
      typeDepth = (typeDepth ?? 0) + (stripped.match(/[{([]/g) ?? []).length;
      typeDepth -= (stripped.match(/[})\]]/g) ?? []).length;
      if (typeDepth <= 0 && /[;}]$/.test(stripped)) typeDepth = undefined;
    } else if (region.startsWith("primitive:")) {
      const name = region.slice("primitive:".length);
      const key = [...used.keys()].findLast((entry) => entry.startsWith(`${region}@`));
      if (new RegExp(`\\b${name}\\b`).test(stripped)) used.set(key, true);
      const what = ownCode(stripped, name);
      if (what)
        own.push(`${file}:${index + 1}: ${what} in the primitive: ${name} region is our code`);
    }
    lines.push({ at: `${file}:${index + 1}`, kind });
  });
  const regionProblems = [...used].flatMap(([key, named]) => {
    const [region, line] = key.split("@");
    const name = region.slice("primitive:".length);
    if (!imported.has(name))
      return [`${file}:${line}: ${name} is not a runtime export of Mastra or the AI SDK`];
    return named ? [] : [`${file}:${line}: the region never uses ${name}`];
  });
  return { lines, problems: [...regionProblems, ...own] };
}

/** The counted files: every source file in the Mastra path, tests left out. */
function countedFiles() {
  const folders = include.map((glob) => glob.replace(/\/\*\*\/\*\.ts$/, ""));
  return folders
    .flatMap((folder) => sourcesUnder(root, folder))
    .filter((file) => file.endsWith(".ts"));
}

test("every hand-rolled marker has a registry row with its reason and status, and every row its code", () => {
  const rows = registryRows(readFileSync(path.join(root, REGISTRY), "utf8"));
  const files = sourcesUnder(root, `${SRC}/`).map((file) => ({
    file,
    text: readFileSync(path.join(root, file), "utf8"),
  }));
  assert.deepEqual(
    problems(rows, markers(files)),
    [],
    `Register hand-written code in ${REGISTRY} with the primitive checked, why it is not enough and its status.`,
  );
});

test("every line of code in the Mastra runtime path sits in a marked region", () => {
  const found = countedFiles().flatMap((file) => {
    const { lines, problems } = regions(file, readFileSync(path.join(root, file), "utf8"));
    return [
      ...problems,
      ...lines
        .filter((line) => line.kind === "unmarked")
        .map((line) => `${line.at}: unmarked code`),
    ];
  });
  assert.deepEqual(
    found,
    [],
    "Mark the code `// hand-rolled: <id>` with a registry row, or `// primitive: <export>` when it only wires up that Mastra or AI SDK export.",
  );
});

test("flags an unregistered marker, an unmarked row, a row without a reason and one without a status", () => {
  const rows = registryRows(
    [
      "| ID | Code | What | Primitive | Why | Status |",
      "| --- | --- | --- | --- | --- | --- |",
      "| HR-01 | `a.ts` | x | y | no option | Awaiting user approval |",
      "| HR-03 | `c.ts` | x | y | no option | Approved by the user 2026-12-05 |",
      "| HR-04 | `d.ts` | x | y |  | Awaiting user approval |",
      "| HR-05 | `e.ts` | x | y | no option | Approved |",
    ].join("\n"),
  );
  const found = markers([
    {
      file: "a.ts",
      text: "// hand-rolled: HR-01 UNAPPROVED (awaiting owner approval)\nexport const a = 1;",
    },
    { file: "c.ts", text: "// hand-rolled: HR-09" },
    { file: "d.ts", text: "// hand-rolled: HR-04" },
    { file: "e.ts", text: "// hand-rolled: HR-05" },
  ]);
  assert.deepEqual(problems(rows, found), [
    "c.ts:1: HR-09 has no row in docs/agent-runtime/hand-rolled.md",
    "HR-03: no code is marked `// hand-rolled: HR-03`",
    "d.ts:1: HR-04 is not approved; its comment must say UNAPPROVED (awaiting owner approval)",
    "HR-04: says no reason",
    'HR-05: status "Approved" is neither awaiting nor approved',
  ]);
});

test("classifies imports, types and marked regions, and flags unmarked code and false primitives", () => {
  const text = [
    'import { Agent } from "@mastra/core/agent";',
    "import {",
    "  local,",
    '} from "./local.js";',
    "interface Options {",
    "  a: string;",
    "}",
    "const loose = 1;",
    "// primitive: Agent",
    "const agent = new Agent({ id: 'x' });",
    "// hand-rolled: HR-01",
    "export function own() {",
    "  return local;",
    "}",
    "// primitive: Mastra",
    "const wired = 2;",
    "// primitive: Agent",
    "const other = 3;",
  ].join("\n");
  const { lines, problems } = regions("f.ts", text);
  assert.deepEqual(
    lines.map((line) => `${line.at.split(":")[1]} ${line.kind}`),
    [
      "1 import",
      "2 import",
      "3 import",
      "4 import",
      "5 type",
      "6 type",
      "7 type",
      "8 unmarked",
      "10 primitive:Agent",
      "12 hand-rolled:HR-01",
      "13 hand-rolled:HR-01",
      "14 hand-rolled:HR-01",
      "16 primitive:Mastra",
      "18 primitive:Agent",
    ],
  );
  assert.deepEqual(problems, [
    "f.ts:15: Mastra is not a runtime export of Mastra or the AI SDK",
    "f.ts:17: the region never uses Agent",
  ]);
});

test("a primitive region holds only plain configuration of a runtime export", () => {
  const text = [
    'import { Agent } from "@mastra/core/agent";',
    'import type { Processor } from "@mastra/core/processors";',
    'import { type StepResult, wrapLanguageModel } from "ai";',
    "// primitive: Agent",
    "const agent = new Agent({",
    '  id: "a?b",',
    "  tools,",
    "  describe: (name) => name,",
    "  memory: remember ? memory : undefined,",
    "  ids: `${runId}:x`,",
    "  model: this.model(target),",
    "  tools: mastraTools(list),",
    "});",
    "// primitive: Processor",
    'const steering = { id: "s" } satisfies Processor;',
    "// primitive: StepResult",
    "const step = 1 as StepResult;",
    "// primitive: wrapLanguageModel",
    "return wrapLanguageModel({ model, middleware });",
  ].join("\n");
  assert.deepEqual(regions("f.ts", text).problems, [
    "f.ts:14: Processor is not a runtime export of Mastra or the AI SDK",
    "f.ts:16: StepResult is not a runtime export of Mastra or the AI SDK",
    "f.ts:8: a function in the primitive: Agent region is our code",
    "f.ts:9: a branch or fallback in the primitive: Agent region is our code",
    "f.ts:10: a template in the primitive: Agent region is our code",
    "f.ts:11: a call to our method in the primitive: Agent region is our code",
    "f.ts:12: a call to mastraTools in the primitive: Agent region is our code",
  ]);
});

test("a primitive loaded on first use counts as imported; other loads and glue do not", () => {
  const text = [
    "export async function build() {",
    "  const [{ createOpenAI }, { buildXAIOAuthFetch: signed }] = await Promise.all([",
    '    import("@ai-sdk/openai"),',
    '    import("@mastra/code-sdk/providers/xai"),',
    "  ]);",
    '  const { helper } = await import("./helper.js");',
    "  // primitive: createOpenAI",
    '  const openai = createOpenAI({ apiKey: "k" });',
    "  // primitive: signed",
    "  return signed({ authStorage });",
    "}",
  ].join("\n");
  const { lines, problems } = regions("f.ts", text);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    lines.map((line) => `${line.at.split(":")[1]} ${line.kind}`),
    [
      "1 unmarked",
      "2 import",
      "3 import",
      "4 import",
      "5 import",
      "6 unmarked",
      "8 primitive:createOpenAI",
      "10 primitive:signed",
      "11 primitive:signed",
    ],
  );
});

test("every file in the Mastra path is counted", () => {
  const counted = countedFiles();
  assert.ok(counted.includes(`${SRC}/models/model-resolver.ts`));
  assert.ok(counted.includes(`${SRC}/providers/model/model-providers.ts`));
});
