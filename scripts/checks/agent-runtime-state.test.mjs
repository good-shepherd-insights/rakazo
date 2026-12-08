// Agent runtimes and their shared modules serve many runs at once in one process, so nothing they
// keep at module level may grow with traffic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentRuntimes,
  NEUTRAL_MODULES,
  sourcesUnder,
  unboundedState,
} from "./agent-runtime-boundary.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("a runtime or shared module keeps no module-level state that grows without a cap", () => {
  const files = [
    ...agentRuntimes(root).flatMap((runtime) => sourcesUnder(root, runtime.folder)),
    ...NEUTRAL_MODULES.flatMap((entry) => sourcesUnder(root, entry)),
  ];
  const texts = files.map((file) => readFileSync(path.join(root, file), "utf8"));
  // Growth from any of these files counts, wherever the collection is declared.
  const code = texts.join("\n");
  const found = files.flatMap((file, index) => unboundedState(file, texts[index], code));
  assert.deepEqual(
    found,
    [],
    "Keep per-run state on the run. Shared caches need a MAX_ limit the code checks before adding.",
  );
});

test("flags an object used as a map, a growing static field and a cache only logged at its limit", () => {
  const text = [
    "const byId: Record<string, number> = {};",
    "export function f(k: string) { byId[k] = 1; }",
    "export class Runtime {",
    "  private static readonly runs = new Map<string, () => void>();",
    "  start(k: string) { Runtime.runs.set(k, () => {}); }",
    "}",
    "const MAX_SEEN = 10;",
    "const seen: Map<string, (x: number) => void> = new Map();",
    "export function g(k: string) { log(seen.size > MAX_SEEN); seen.set(k, () => {}); }",
    "const checked = {};",
    "export function h(k: string) { return checked[k] === 1; }",
  ].join("\n");
  assert.deepEqual(unboundedState("x.ts", text), [
    "x.ts:1: byId is shared by every run and has no MAX_ cap",
    "x.ts:4: runs is shared by every run and has no MAX_ cap",
    "x.ts:8: seen is shared by every run and has no MAX_ cap",
  ]);
});

test("flags a map grown with ??=, a collection grown from another file, and one held in an object", () => {
  const text = [
    "const memo: Record<string, number> = {};",
    "export const shared = new Map<string, number>();",
    "const store = {",
    "  runs: new Map<string, number>(),",
    "  limit: 3,",
    "};",
    "export function f(k: string) { memo[k] ??= 1; store.runs.set(k, 1); }",
  ].join("\n");
  const elsewhere = 'import { shared } from "./x.js";\nshared.set("k", 1);\n';
  assert.deepEqual(unboundedState("x.ts", text, `${text}\n${elsewhere}`), [
    "x.ts:1: memo is shared by every run and has no MAX_ cap",
    "x.ts:2: shared is shared by every run and has no MAX_ cap",
    "x.ts:4: store.runs is shared by every run and has no MAX_ cap",
  ]);
});

test("flags collections held in a one-line or typed module-level object", () => {
  const text = [
    "const store = { runs: new Map<string, number>(), limit: 3 };",
    "const queue: { pending: string[] } = { pending: [] as string[] };",
    "const fixed = { names: new Set<string>() };",
    "export function f(k: string) { store.runs.set(k, 1); queue.pending.push(k); }",
  ].join("\n");
  assert.deepEqual(unboundedState("x.ts", text), [
    "x.ts:1: store.runs is shared by every run and has no MAX_ cap",
    "x.ts:2: queue.pending is shared by every run and has no MAX_ cap",
  ]);
});

test("flags a collection whose long typed declaration Biome wraps after the =", () => {
  const text = [
    "const pendingByRunId: Map<string, { settle: Promise<void>; startedAt: number }> =",
    "  new Map();",
    "const byKey: Record<string, { value: string; expiresAt: number; source: string }> =",
    "  {};",
    "export class Pool {",
    "  private static readonly waitingRequestsByProvider: Map<string, Array<() => void>> =",
    "    new Map();",
    "  wait(k: string) { Pool.waitingRequestsByProvider.set(k, []); }",
    "}",
    "export function f(k: string) { pendingByRunId.set(k, { settle: Promise.resolve(), startedAt: 0 }); byKey[k] = { value: k, expiresAt: 0, source: k }; }",
  ].join("\n");
  assert.deepEqual(unboundedState("x.ts", text), [
    "x.ts:1: pendingByRunId is shared by every run and has no MAX_ cap",
    "x.ts:3: byKey is shared by every run and has no MAX_ cap",
    "x.ts:6: waitingRequestsByProvider is shared by every run and has no MAX_ cap",
  ]);
});

test("flags a growing module-level collection or let, but not a capped cache or a fixed table", () => {
  const text = [
    "let current;",
    "const seen = new Map();",
    "export function f(k) { seen.set(k, 1); }",
    "const MAX_CACHE = 10;",
    "const cache = new Map();",
    "export function g(k) { if (cache.size >= MAX_CACHE) cache.clear(); cache.set(k, 1); }",
    'const NAMES = new Set(["a", "b"]);',
    "const queue = [];",
    "export function h(x) { queue.push(x); }",
    "const runs = new WeakMap();",
    "export function i(r) { runs.set(r, 1); }",
  ].join("\n");
  assert.deepEqual(unboundedState("x.ts", text), [
    "x.ts:1: module-level let is shared by every run",
    "x.ts:2: seen is shared by every run and has no MAX_ cap",
    "x.ts:8: queue is shared by every run and has no MAX_ cap",
  ]);
});
