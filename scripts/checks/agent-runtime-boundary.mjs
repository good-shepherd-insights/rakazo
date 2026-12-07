// What keeps agent runtimes apart, lean and safe to run at scale. Each agent runtime lives in its
// own folder, providers/agent-runtime/<id>/. Code runtimes share lives in runtime-neutral modules.
// The runtime factory is the one place they meet.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const SRC = "packages/adapters/src";
export const FACTORY = `${SRC}/runtime/agent-runtime-factory.ts`;
export const PROVIDER_RUNTIMES = `${SRC}/providers/agent-runtime`;

/** Every agent runtime: its folder, and the packages only it may import. */
export function agentRuntimes(root) {
  const providers = readdirSync(path.join(root, PROVIDER_RUNTIMES), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ id: entry.name, folder: `${PROVIDER_RUNTIMES}/${entry.name}/` }));
  return providers.map((runtime) => {
    const packages = RUNTIME_PACKAGES[runtime.id];
    if (!packages) {
      throw new Error(
        `Name the packages ${runtime.folder} owns in RUNTIME_PACKAGES in agent-runtime-boundary.mjs.`,
      );
    }
    return { ...runtime, packages };
  });
}

/**
 * The framework packages each provider runtime owns; no code outside its folder imports them. The
 * AI SDK is not one: it is the model contract every runtime and provider folder shares.
 */
const RUNTIME_PACKAGES = {
  mastra: /^@mastra\//,
};

/**
 * Model packages every provider folder shares, like the AI SDK: code-sdk's subscription sign-ins
 * and their request signing. Only these narrow subpaths; its root pulls in agent-browser,
 * stagehand and memory, and stays the Mastra runtime's.
 */
export const SHARED_MODEL_PACKAGES = /^@mastra\/code-sdk\/(?:auth|providers)\/[\w./-]+$/;

/** Whether `spec` is a shared model package any folder may import as the model contract. */
export const sharedModelImport = (spec) => SHARED_MODEL_PACKAGES.test(spec);

/**
 * The one runtime module other code may import: Mastra's bundled model registry (model ids, hosts,
 * image and reasoning support), which model listing, the model resolver and vision checks read.
 * It only reads `@mastra/core/llm` data, so reaching it is not reaching the runtime.
 */
export const RUNTIME_REGISTRY_MODULE = `${PROVIDER_RUNTIMES}/mastra/mastra-model-registry.ts`;

const isRegistryModule = (file) =>
  file.replace(/\.(?:m?js|m?ts|tsx)\/?$/, ".ts").replace(/\/$/, "") === RUNTIME_REGISTRY_MODULE;

/**
 * The runtime an import from `file` belongs to: its package, or a path into its folder. Shared by
 * the isolation checks and the agent-runtime-owned-imports ratchet, so they agree on ownership.
 */
export function runtimeOwning(runtimes, file, spec) {
  if (sharedModelImport(spec)) return undefined;
  const target = spec.startsWith(".")
    ? `${path.posix.normalize(path.posix.join(path.posix.dirname(file), spec))}/`
    : undefined;
  if (target && isRegistryModule(target)) return undefined;
  return runtimes.find((runtime) =>
    target ? target.startsWith(runtime.folder) : runtime.packages.test(spec),
  );
}

/** Modules every runtime shares. They stay runtime-neutral: none reaches any runtime's code. */
export const NEUTRAL_MODULES = [
  `${SRC}/runtime/tools/`,
  `${SRC}/runtime/runtime-model.ts`,
  `${SRC}/runtime/context/turn-history.prompt.ts`,
  `${SRC}/runtime/transcript/run-transcript.ts`,
  `${SRC}/runtime/transcript/kept-text.ts`,
  `${SRC}/runtime/agent-runtime-kind.ts`,
  `${SRC}/runtime/agent-runtime-options.ts`,
  `${SRC}/runtime/runtime-errors.ts`,
  `${SRC}/runtime/runtime-limits.ts`,
  `${SRC}/runtime/thinking-levels.ts`,
  `${SRC}/runs/turn/turn-checkpoint.ts`,
  `${SRC}/runs/turn/turn-opening.ts`,
  `${SRC}/models/local-provider-id.ts`,
  `${SRC}/models/model-target.ts`,
  `${SRC}/telemetry/`,
];

const isTest = (file) => /\.(?:test|test-support)\.(?:m?ts|tsx|m?js)$/.test(file);
const SOURCE = /\.(?:m?ts|tsx|m?js)$/;

/** Source files under a folder, or the file itself, without tests. */
export function sourcesUnder(root, entry) {
  const full = path.join(root, entry);
  if (!existsSync(full)) return [];
  if (statSync(full).isFile()) return [entry];
  return readdirSync(full, { recursive: true })
    .map((name) => `${entry.replace(/\/$/, "")}/${name}`)
    .filter((file) => SOURCE.test(file) && !isTest(file));
}

const STRING_OR_COMMENT =
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

/**
 * The code with comments blanked out, line breaks kept. Strings are skipped as a whole, so a
 * string such as "image/*" cannot open a comment that hides the code after it.
 */
export const stripComments = (text) =>
  text.replace(STRING_OR_COMMENT, (match, string) =>
    string === undefined ? match.replace(/[^\n]/g, " ") : match,
  );

const STATIC_IMPORT =
  /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;
// A template literal with no substitution is a fixed path too.
const DYNAMIC_IMPORT = /\bimport\(\s*(?:["']([^"']+)["']|`([^`$]+)`)\s*\)/g;

/** Every module path a file's code imports: static, type-only, re-exported or dynamic. */
export function importSpecs(text) {
  const code = stripComments(text);
  const found = [];
  for (const pattern of [STATIC_IMPORT, DYNAMIC_IMPORT]) {
    for (const match of code.matchAll(pattern)) {
      found.push({
        spec: match[1] ?? match[2],
        line: code.slice(0, match.index + match[0].search(/\S/)).split("\n").length,
      });
    }
  }
  return found;
}

/** Every import a file makes, resolved. */
export function importsOf(root, file) {
  if (!SOURCE.test(file)) return [];
  return importSpecs(readFileSync(path.join(root, file), "utf8")).map(({ spec }) =>
    resolve(root, file, spec),
  );
}

/**
 * Where an import leads: a source file, or a package name. The package's own name leads to its
 * entry file, so a runtime cannot reach another through the barrel. A relative import that
 * resolves to nothing is reported, never skipped.
 */
function resolve(root, from, spec) {
  if (spec === "@rakazo/adapters") return { file: `${SRC}/index.ts`, spec };
  if (spec.startsWith("@rakazo/adapters/")) {
    const file = adaptersSubpath(root, spec);
    return file ? { file, spec } : { unresolved: true, spec };
  }
  if (!spec.startsWith(".")) return { pkg: spec, spec };
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  const stem = base.replace(/\.(?:m?js|m?ts|tsx)$/, "");
  // Source first; any other file that exists (a JSON import) is a leaf with no imports.
  for (const candidate of [`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${base}/index.ts`]) {
    if (existsSync(path.join(root, candidate))) return { file: candidate, spec };
  }
  if (existsSync(path.join(root, base)) && statSync(path.join(root, base)).isFile()) {
    return { file: base, spec };
  }
  return { unresolved: true, spec };
}

/** The file a subpath of the adapters package exports, from its package.json. */
function adaptersSubpath(root, spec) {
  const manifest = JSON.parse(
    readFileSync(path.join(root, "packages/adapters/package.json"), "utf8"),
  );
  const target = manifest.exports?.[`.${spec.slice("@rakazo/adapters".length)}`];
  const file = typeof target === "string" ? target : (target?.import ?? target?.default);
  return file ? path.posix.join("packages/adapters", file) : undefined;
}

/**
 * Walks the imports from `entries` and reports every chain that reaches a forbidden file or
 * package. Dynamic imports count too: loading another runtime lazily is still depending on it.
 */
export function forbiddenChains(root, entries, isForbidden) {
  const hits = [];
  const imports = new Map();
  const importsOfFile = (file) => {
    if (!imports.has(file)) imports.set(file, importsOf(root, file));
    return imports.get(file);
  };
  for (const entry of entries) {
    const seen = new Set([entry]);
    const queue = [[entry]];
    while (queue.length) {
      const chain = queue.shift();
      for (const target of importsOfFile(chain.at(-1))) {
        const name = target.file ?? target.pkg ?? `${target.spec} (unresolved)`;
        if (target.unresolved) {
          hits.push(`${[...chain, name].join(" -> ")}: cannot be resolved`);
          continue;
        }
        if (target.file && isRegistryModule(target.file)) continue;
        if (isForbidden(target)) {
          hits.push([...chain, name].join(" -> "));
          continue;
        }
        if (!target.file || seen.has(target.file) || isTest(target.file)) continue;
        seen.add(target.file);
        queue.push([...chain, target.file]);
      }
    }
  }
  return [...new Set(hits)];
}

export const inFolder = (folder) => (target) => Boolean(target.file?.startsWith(folder));
/** Whether an import reaches the runtime's packages; a shared model package is reached by all. */
export const ownsPackage = (runtime) => (target) =>
  Boolean(
    target.pkg && runtime.packages?.test(target.pkg) && !SHARED_MODEL_PACKAGES.test(target.pkg),
  );

// --- Duplication -----------------------------------------------------------------------------

/** Long enough that only copied logic matches, not a shared idiom: about six lines of code. */
export const CLONE_TOKENS = 60;
/**
 * A run that repeats one short pattern (a list of fields, a union of names, a row of optional
 * spreads) matches any other such list once names are made alike, so it is not a copy. Measured
 * on the runtimes' code: 99% of code windows repeat themselves under 0.76 of the time; those lists
 * repeat 0.90 or more.
 */
export const MAX_REPETITION = 0.85;
const MAX_PERIOD = 30;
/** Wording this long is a sentence someone reads; it has one home. Names (no spaces) are not. */
export const MIN_DUPLICATE_LITERAL = 20;

const TOKEN =
  /`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[A-Za-z_$][\w$]*|\d[\w.]*|=>|===|!==|\?\?|\?\.|\.\.\.|[^\s\w]/g;
// A `${…}` placeholder, including one whose expression holds an object or a call with braces.
const TEMPLATE_SLOT = /\$\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g;
const IMPORT_STATEMENT = /^\s*(?:import|export)\s[^;]*?\sfrom\s+["'][^"']+["'];?/gm;

// Words that give code its shape; any other name is a placeholder, so a copy with renamed
// variables still matches.
const KEYWORDS = new Set(
  (
    "as async await break case catch class const continue default delete do else enum export " +
    "extends false finally for from function if implements import in instanceof interface let new " +
    "null of private protected public readonly return satisfies static super switch this throw " +
    "true try type typeof undefined var void while yield"
  ).split(" "),
);
const NAME = /^[A-Za-z_$][\w$]*$/;
const shapeOf = (text) => (NAME.test(text) && !KEYWORDS.has(text) ? "$name" : text);

/**
 * The tokens of a file's code, without comments and import lines: each token's text, its shape
 * (names made alike) and its line.
 */
export function tokensOf(text) {
  const code = stripComments(text).replace(IMPORT_STATEMENT, (statement) =>
    statement.replace(/[^\n]/g, " "),
  );
  const tokens = [];
  let line = 1;
  let last = 0;
  for (const match of code.matchAll(TOKEN)) {
    for (let index = last; index < match.index; index++) if (code[index] === "\n") line++;
    last = match.index;
    // A template's placeholders become one marker, so renaming one does not hide copied wording.
    const token = match[0].startsWith("`") ? match[0].replace(TEMPLATE_SLOT, "<slot>") : match[0];
    tokens.push({ text: token, shape: shapeOf(token), line });
  }
  return tokens;
}

/** A 32-bit hash per token, so a window's hash rolls in constant time. */
function tokenHash(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
}

const BASE = 1000003;
const BASE_TO_WINDOW = (() => {
  let power = 1;
  for (let step = 1; step < CLONE_TOKENS; step++) power = Math.imul(power, BASE);
  return power >>> 0;
})();

/** Calls `visit(start, hash)` for every window of CLONE_TOKENS tokens, rolling the hash. */
function eachWindow(hashes, visit) {
  let hash = 0;
  for (let index = 0; index < hashes.length; index++) {
    if (index >= CLONE_TOKENS) {
      hash = (hash - Math.imul(hashes[index - CLONE_TOKENS], BASE_TO_WINDOW)) >>> 0;
    }
    hash = (Math.imul(hash, BASE) + hashes[index]) >>> 0;
    if (index >= CLONE_TOKENS - 1) visit(index - CLONE_TOKENS + 1, hash);
  }
}

const sameWindow = (a, aStart, b, bStart) => {
  for (let offset = 0; offset < CLONE_TOKENS; offset++) {
    if (a[aStart + offset].shape !== b[bStart + offset].shape) return false;
  }
  return true;
};

/** The largest share of a window that recurs a short period later: near 1 for a repeated list. */
const repetitionOf = (tokens, start) => {
  let most = 0;
  for (let period = 1; period <= MAX_PERIOD; period++) {
    let same = 0;
    for (let offset = 0; offset + period < CLONE_TOKENS; offset++) {
      if (tokens[start + offset].shape === tokens[start + offset + period].shape) same++;
    }
    most = Math.max(most, same / (CLONE_TOKENS - period));
  }
  return most;
};

/** A literal's own wording: its quotes and template slots left out. */
const wordingOf = (literal) => literal.slice(1, -1).replaceAll("<slot>", "").trim();

/** A `bestEffort` label names a log line, like an identifier; it is not wording to share. */
const isLogLabel = (tokens, index) =>
  tokens[index - 1]?.text === "(" && tokens[index - 2]?.text === "bestEffort";

const stringLiterals = (tokens) =>
  tokens.filter((token, index) => {
    if (!/^["'`]/.test(token.text) || isLogLabel(tokens, index)) return false;
    const wording = wordingOf(token.text);
    return wording.length >= MIN_DUPLICATE_LITERAL && /\w \w/.test(wording);
  });

/**
 * Code or wording in a guarded file that also appears in another source file, even with its names
 * changed. Each finding names both places, so the fix is to give it one home that both import.
 */
export function duplicates(sources, guarded) {
  const files = new Map(
    Object.entries(sources).map(([file, text]) => {
      const tokens = tokensOf(text);
      return [file, { tokens, hashes: tokens.map((token) => tokenHash(token.shape)) }];
    }),
  );
  const guardedWindows = new Map();
  for (const file of guarded) {
    const source = files.get(file);
    if (!source) continue;
    eachWindow(source.hashes, (start, hash) => {
      const list = guardedWindows.get(hash) ?? [];
      list.push({ file, start });
      guardedWindows.set(hash, list);
    });
  }
  const found = new Map();
  for (const [file, { tokens, hashes }] of files) {
    eachWindow(hashes, (start, hash) => {
      for (const origin of guardedWindows.get(hash) ?? []) {
        if (origin.file === file) continue;
        const originTokens = files.get(origin.file).tokens;
        if (!sameWindow(originTokens, origin.start, tokens, start)) continue;
        if (repetitionOf(tokens, start) >= MAX_REPETITION) continue;
        const pair = [origin.file, file].sort().join("|");
        if (found.has(pair)) continue;
        const places = [
          `${origin.file}:${originTokens[origin.start].line}`,
          `${file}:${tokens[start].line}`,
        ].sort();
        found.set(pair, `copied code: ${places.join(" and ")}`);
      }
    });
  }
  const literalHomes = new Map();
  for (const [file, { tokens }] of files) {
    for (const token of stringLiterals(tokens)) {
      // Keyed on the words, so the same sentence in other quotes is the same sentence.
      const wording = wordingOf(token.text);
      const homes = literalHomes.get(wording) ?? [];
      homes.push(`${file}:${token.line}`);
      literalHomes.set(wording, homes);
    }
  }
  for (const file of guarded) {
    for (const token of stringLiterals(files.get(file)?.tokens ?? [])) {
      const homes = literalHomes.get(wordingOf(token.text)) ?? [];
      const inFiles = new Set(homes.map((home) => home.replace(/:\d+$/, "")));
      if (inFiles.size > 1)
        found.set(`text:${token.text}`, `copied text ${token.text}: ${homes.join(", ")}`);
    }
  }
  return [...found.values()];
}

// --- State that outlives a run ---------------------------------------------------------------

const EMPTY_COLLECTION = String.raw`(?:new\s+(?:Map|Set|Array)\b|\[\s*\]|\{\s*\}|Object\.create\(null\))`;
// At module level: `const`/`var` names an empty collection, even behind a type with `=>` in it.
const MODULE_COLLECTION = new RegExp(
  String.raw`^(?:export\s+)?(?:const|var)\s+(\w+)\b.*?=\s*${EMPTY_COLLECTION}`,
);
// In a class: a static field is module-level state too.
const STATIC_COLLECTION = new RegExp(
  String.raw`^\s+(?:(?:private|protected|public)\s+)?static\s+(?:readonly\s+)?#?(\w+)\b.*?=\s*${EMPTY_COLLECTION}`,
);
// A module-level object literal, on one line or opening a block, whose fields may hold collections.
const MODULE_OBJECT = /^(?:export\s+)?(?:const|var)\s+(\w+)\b.*?=\s*\{(.*)$/;
const OBJECT_FIELD = new RegExp(String.raw`(?:^|[{,])\s*(\w+)\s*:\s*${EMPTY_COLLECTION}`, "g");

/** Where a module-level collection is declared, by the path code reaches it through. */
function moduleCollections(file, lines) {
  const found = [];
  let object;
  lines.forEach((written, index) => {
    const at = `${file}:${index + 1}`;
    // Biome wraps a long typed declaration after its `=`; read the two lines as one.
    const line = /=\s*$/.test(written) ? `${written} ${lines[index + 1]?.trim() ?? ""}` : written;
    const fieldsOf = (owner, text) => {
      for (const field of text.matchAll(OBJECT_FIELD)) {
        found.push({ at, path: `${owner}\\.${field[1]}`, name: `${owner}.${field[1]}` });
      }
    };
    if (object) {
      if (/^\S/.test(line)) object = undefined;
      else {
        fieldsOf(object, line);
        return;
      }
    }
    const name = line.match(MODULE_COLLECTION)?.[1] ?? line.match(STATIC_COLLECTION)?.[1];
    if (name) {
      found.push({ at, path: name, name });
      return;
    }
    const literal = line.match(MODULE_OBJECT);
    if (!literal) return;
    fieldsOf(literal[1], `{${literal[2]}`);
    // Fields on the following indented lines belong to it too, until the next top-level line.
    object = literal[1];
  });
  return found;
}

/**
 * Module-level state is shared by every run in the process, so it must not grow with traffic: no
 * module-level `let`, and a module-level or static Map, Set, array or object (or one held in a
 * module-level object) that code adds to only when an `if` checks it against a MAX_ limit first.
 * `code` is the other code searched for growth, so growth from another module counts. WeakMap and
 * WeakSet never keep a run alive, so they are fine.
 */
export function unboundedState(file, text, code = text) {
  const lines = stripComments(text).split("\n");
  const findings = lines.flatMap((line, index) =>
    /^(?:export\s+)?let\s/.test(line)
      ? [`${file}:${index + 1}: module-level let is shared by every run`]
      : [],
  );
  for (const { at, path: reach, name } of moduleCollections(file, lines)) {
    // A table filled once where it is declared never grows; only one the code adds to can.
    const grows = new RegExp(
      String.raw`\b${reach}(?:\.(?:set|add|push|unshift|splice)\(|\[[^\]]+\]\s*(?:\?\?|\|\||&&)?=(?!=))`,
    ).test(code);
    if (!grows) continue;
    const capped = new RegExp(
      String.raw`\bif\s*\([^)]*\b${reach}\.(?:size|length)\s*>=?\s*MAX_[A-Z_]+`,
    ).test(code);
    if (!capped) findings.push(`${at}: ${name} is shared by every run and has no MAX_ cap`);
  }
  return findings.sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]));
}
