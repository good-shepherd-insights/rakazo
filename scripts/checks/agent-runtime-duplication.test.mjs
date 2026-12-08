// The Mastra runtime and the runtime-neutral modules hold no copied code or wording: everything
// they share with other code has one home that both import.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentRuntimes,
  duplicates,
  NEUTRAL_MODULES,
  SRC,
  sourcesUnder,
} from "./agent-runtime-boundary.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("no code or wording in a runtime or shared module is copied elsewhere in the adapters", () => {
  const all = sourcesUnder(root, `${SRC}/`);
  const sources = Object.fromEntries(
    all.map((file) => [file, readFileSync(path.join(root, file), "utf8")]),
  );
  const guarded = [
    ...agentRuntimes(root).flatMap((runtime) => sourcesUnder(root, runtime.folder)),
    ...NEUTRAL_MODULES.flatMap((entry) => sourcesUnder(root, entry)),
  ];
  assert.ok(guarded.length > 0, "no guarded sources found");
  assert.deepEqual(
    duplicates(sources, guarded),
    [],
    "Give each copy one home, in a runtime-neutral module, and import it from both places.",
  );
});

// The finder itself, on fixtures.
/** About seven lines of ordinary logic, with its names drawn from `name`. */
const block = (name) =>
  [
    `async function ${name}Load(${name}Id, ${name}Cache) {`,
    `  const ${name}Hit = ${name}Cache.get(${name}Id);`,
    `  if (${name}Hit !== undefined && !${name}Hit.expired) return ${name}Hit.value;`,
    `  const ${name}Row = await fetchRow(${name}Id, { retries: 3 });`,
    `  if (!${name}Row) throw new Error("missing " + ${name}Id);`,
    `  ${name}Cache.set(${name}Id, { value: ${name}Row, expired: false });`,
    `  return ${name}Row;`,
    "}",
  ].join("\n");

test("finds a block of code copied out of a guarded file word for word", () => {
  const sources = { "g.ts": `${block("v")}\n`, "other.ts": `// copy\n${block("v")}\n` };
  assert.deepEqual(duplicates(sources, ["g.ts"]), ["copied code: g.ts:1 and other.ts:2"]);
});

test("finds a copy whose names were changed", () => {
  const sources = { "g.ts": `${block("v")}\n`, "other.ts": `${block("renamed")}\n` };
  assert.deepEqual(duplicates(sources, ["g.ts"]), ["copied code: g.ts:1 and other.ts:1"]);
});

test("finds a sentence written in two places but not a shared name or a short phrase", () => {
  const sources = {
    "g.ts":
      'const a = "Waiting for the user to answer.";\nconst b = "create_child_routine_x";\nconst c = "Stopped.";\n',
    "other.ts":
      'say("Waiting for the user to answer.");\nrun("create_child_routine_x", "Stopped.");\n',
  };
  assert.deepEqual(duplicates(sources, ["g.ts"]), [
    'copied text "Waiting for the user to answer.": g.ts:1, other.ts:1',
  ]);
});

test("finds copied wording in a template even with its placeholders renamed", () => {
  const sources = {
    "g.ts": `const p = \`\${prompt}\\n\\nAdditional user context:\\n\${lines.join()}\`;\n`,
    "other.ts": `const q = \`\${request.prompt}\\n\\nAdditional user context:\\n\${steering}\`;\n`,
  };
  assert.equal(duplicates(sources, ["g.ts"]).length, 1);
});

test("does not count a short template that is mostly placeholders as copied wording", () => {
  const sources = {
    "g.ts": `const a = \`\${server.id} \${context.spaceId} \${context.userId}\`;\nconst b = \`\${label} failed: \${reason}\`;\nconst e = \`\${job} went bad \${why}\`;\n`,
    "other.ts": `const c = \`\${x.id} \${y.spaceId} \${z.userId}\`;\nconst d = \`\${what} failed: \${theirs}\`;\nconst f = \`\${task} went bad \${cause}\`;\n`,
  };
  assert.deepEqual(duplicates(sources, ["g.ts"]), []);
});

test("finds a copied table of rows whose wording repeats in a regular pattern", () => {
  const words =
    "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray".split(
      " ",
    );
  // Every window of this table repeats itself 0.73 of the time: a lower MAX_REPETITION misses it.
  const table = (rows) =>
    Array.from(
      { length: 6 },
      (_, r) => `${rows}.push(${JSON.stringify(words.slice(r * 4, r * 4 + 4))});`,
    ).join("\n");
  const sources = { "g.ts": `${table("rows")}\n`, "other.ts": `${table("entries")}\n` };
  assert.deepEqual(duplicates(sources, ["g.ts"]), ["copied code: g.ts:1 and other.ts:1"]);
});

test("does not count a bestEffort label used in other files as copied wording", () => {
  const sources = {
    "g.ts": 'void bestEffort("cancel unread response body", body.cancel());\n',
    "other.ts": 'void bestEffort("cancel unread response body", stream.cancel());\n',
  };
  assert.deepEqual(duplicates(sources, ["g.ts"]), []);
});

test("does not count a row of optional spreads, a common idiom, as a copy", () => {
  const row = (source) =>
    ["maxOutputTokens", "temperature", "topP", "seed", "stopSequences"]
      .map((key) => `  ...(${source}.${key} !== undefined ? { ${key}: ${source}.${key} } : {}),`)
      .join("\n");
  const sources = {
    "g.ts": `const settings = {\n${row("model")}\n};\n`,
    "other.ts": `const options = {\n${row("request")}\n};\n`,
  };
  assert.deepEqual(duplicates(sources, ["g.ts"]), []);
});

test("finds a sentence copied into other quotes, or into a template with a braced placeholder", () => {
  const sources = {
    "g.ts": `const a = "The tool call was stopped before it ran.";\nconst b = \`Saved \${JSON.stringify({ id: 1 })} and moved on to the next step.\`;\n`,
    "other.ts": `const c = \`The tool call was stopped before it ran.\`;\nconst d = \`Saved \${row} and moved on to the next step.\`;\n`,
  };
  assert.equal(duplicates(sources, ["g.ts"]).length, 2);
});

test("does not count a long run of one repeated shape, like a field list or a union, as a copy", () => {
  const fields = Array.from({ length: 16 }, (_, i) => `f${i}: call.f${i},`).join(" ");
  const optional = Array.from({ length: 16 }, (_, i) => `o${i}?: string;`).join(" ");
  const union = Array.from({ length: 40 }, (_, i) => `T${i}`).join(" | ");
  const pairs = [
    [`const a = { ${fields} };`, `const b = { ${fields.replace(/call/g, "row")} };`],
    [`interface A { ${optional} }`, `interface B { ${optional.replace(/o(\d)/g, "p$1")} }`],
    [`type U = ${union};`, `type V = ${union.replace(/T/g, "S")};`],
  ];
  for (const [mine, theirs] of pairs) {
    assert.deepEqual(duplicates({ "g.ts": `${mine}\n`, "other.ts": `${theirs}\n` }, ["g.ts"]), []);
  }
});

test("ignores imports, comments and blocks shorter than the clone length", () => {
  const short = block("v").split("\n").slice(0, 2).join("\n");
  const sources = {
    "g.ts": `import { a, b, c, d, e } from "./x.js";\n/* ${block("v")} */\n${short}\n`,
    "other.ts": `import { a, b, c, d, e } from "./x.js";\n/* ${block("v")} */\n${short}\n`,
  };
  assert.deepEqual(duplicates(sources, ["g.ts"]), []);
});
