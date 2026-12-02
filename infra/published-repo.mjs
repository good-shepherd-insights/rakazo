// Copies packages/core's PUBLISHED_REPO into the files that cannot import it: Compose files, env
// examples, installers, cloud-init, Dockerfiles and docs. A fork edits that one constant and runs
// `node infra/published-repo.mjs`; scripts/checks/published-repo.test.mjs fails while a copy drifts.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const SEAM_FILE = "packages/core/src/deployment/published-repo.ts";
/** The images CI publishes; the same list drives its build matrix. */
export const IMAGES_FILE = ".github/actions/list-images/images.json";

/** Owners reserved for fixtures, like example.com: they never name a real repository. */
const FIXTURE_OWNER = /^example(?:-[a-z0-9-]+)?$/i;

/** Files that name another repository on purpose, for every kind of reference. */
export const ALLOWED = new Map([
  ["CHANGELOG.md", "release history names what shipped at the time"],
  ["scripts/checks/published-repo.test.mjs", "fixture: exercises these patterns with other owners"],
]);

/**
 * github.com paths that are the project's community home rather than where a deployment comes
 * from, so they keep naming upstream on a fork.
 */
export const UPSTREAM_PATHS = new Map([
  ["issues", "bug reports and support go to the project's tracker"],
  ["pull", "references to changes merged upstream"],
  ["stargazers", "star badges count the project's stars"],
  ["releases", "desktop, CLI and Android release artifacts are published upstream"],
  ["actions", "links to the project's CI runs"],
  ["blob", "links to the project's published docs and policies"],
]);

/** Files whose bare github.com links name the project's home on purpose. */
export const UPSTREAM_FILES = new Map([
  ["apps/web/src/pages/shell/composer/github-star-prompt.tsx", "asks users to star the project"],
  ["apps/web/src/pages/shell/composer/github-star-prompt.test.tsx", "tests the star prompt"],
  ["apps/web/e2e/shell/github-star-prompt.spec.ts", "tests the star prompt"],
  ["packages/auth/src/welcome-email.tsx", "points new users at the project's home"],
  [
    "packages/adapters/src/tools/builtin-skills.prompt.ts",
    "model-facing text about where the project's code lives; changing it is a prompt change",
  ],
  ["apps/cli/package.json", "npm metadata of the CLI package the project publishes"],
  ...[
    "packages/adapters/src/web/web-ssrf.ts",
    "packages/adapters/src/providers/web/keenable/keenable-web.ts",
    "packages/adapters/src/providers/web/keenable/keenable-web.test.ts",
    "packages/adapters/src/providers/web/keyless-http/keyless-http-web.ts",
    "packages/adapters/src/providers/web/parallel/parallel-web.ts",
    "packages/adapters/src/providers/web/parallel/parallel-web.test.ts",
  ].map((file) => [file, "the User-Agent tells third-party sites which project is calling"]),
]);
/** The marketing site is the project's own and may name upstream (AGENTS.md). */
const upstreamFile = (file) => UPSTREAM_FILES.has(file) || file.startsWith("apps/www/");

/** TypeScript imports the seam from `@rakazo/core`, so any copy there is a duplicate. */
export const importsSeam = (file) => /\.(?:[cm]?ts|tsx)$/.test(file);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where the published repository's name appears. Group 1 is `owner/repo`.
 * - image: a published image. A digest-pinned one (`app@sha256:` or `app:v1@sha256:`) is left
 *   alone: it names bytes someone already published, which no other namespace holds.
 * - download: a raw file from the repository's `infra` tree, which installers fetch.
 * - repo: the repository itself (clone, deploy and update sources). Only the names the image and
 *   download references use count, so third-party repositories never match.
 */
export function referenceKinds(imageNames) {
  const names = imageNames.map(escapeRegExp).join("|");
  return [
    {
      kind: "image",
      pattern: new RegExp(
        String.raw`ghcr\.io\/([a-z0-9._-]+\/[a-z0-9._-]+)\/(?:(?:${names})(?![\w.-])(?!(?::[\w.-]+)?@sha256:)|\*)`,
        "dg",
      ),
      expected: (repo) => repo.toLowerCase(),
    },
    {
      kind: "download",
      pattern:
        /raw\.githubusercontent\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/(?=[^/\s]+\/infra\b)/dg,
      expected: (repo) => repo,
    },
    {
      kind: "repo",
      pattern:
        /(?<![\w.-])github\.com[/:]([A-Za-z0-9._-]+\/[A-Za-z0-9_-]+)(?![\w-])(?:\.git)?(?:\/([A-Za-z]+))?/dg,
      expected: (repo) => repo,
      keep: (match, file, projectNames) =>
        !projectNames.has(match[1].split("/")[1].toLowerCase()) ||
        UPSTREAM_PATHS.has(match[2]) ||
        upstreamFile(file),
    },
  ];
}

export function publishedRepo() {
  const text = readFileSync(path.join(root, SEAM_FILE), "utf8");
  const matches = [...text.matchAll(/^export const PUBLISHED_REPO = "([^"/]+\/[^"/]+)";$/gm)];
  if (matches.length !== 1) throw new Error(`${SEAM_FILE} must declare PUBLISHED_REPO once`);
  return matches[0][1];
}

export function publishedImageNames() {
  return JSON.parse(readFileSync(path.join(root, IMAGES_FILE), "utf8")).map((image) => image.name);
}

/** What a scan compares against: the repository, its image names and the project's repo names. */
export function scanContext(repo, imageNames, texts = []) {
  const kinds = referenceKinds(imageNames);
  const projectNames = new Set([repo.split("/")[1].toLowerCase()]);
  for (const text of texts) {
    for (const { pattern } of kinds.filter(({ kind }) => kind !== "repo")) {
      for (const match of text.matchAll(pattern)) {
        projectNames.add(match[1].split("/")[1].toLowerCase());
      }
    }
  }
  return { repo, kinds, projectNames };
}

/** Every reference in `text`, with where its `owner/repo` sits and what it should say. */
export function references(text, file, { repo, kinds, projectNames }) {
  const found = [];
  for (const { kind, pattern, expected, keep } of kinds) {
    for (const match of text.matchAll(pattern)) {
      if (FIXTURE_OWNER.test(match[1].split("/")[0])) continue;
      if (keep?.(match, file, projectNames)) continue;
      const [start, end] = match.indices[1];
      const line = text.slice(0, start).split("\n").length;
      found.push({ kind, line, start, end, found: match[1], expected: expected(repo) });
    }
  }
  return found;
}

/**
 * References that disagree with the seam. In a file that can import the seam (`copiesAllowed`
 * false) every reference counts, whatever it names.
 */
export function staleReferences(text, file, context, copiesAllowed = true) {
  return references(text, file, context).filter(
    (hit) => !copiesAllowed || hit.found !== hit.expected,
  );
}

export function rewrite(text, file, context) {
  return references(text, file, context)
    .sort((a, b) => b.start - a.start)
    .reduce(
      (current, hit) => current.slice(0, hit.start) + hit.expected + current.slice(hit.end),
      text,
    );
}

/** Tracked files that could hold a reference, minus the allowed ones. */
export function candidateFiles() {
  let listed = "";
  try {
    listed = execFileSync(
      "git",
      ["grep", "-lIE", "ghcr\\.io/|raw\\.githubusercontent\\.com/|github\\.com[/:]", "--", "."],
      { cwd: root, encoding: "utf8" },
    );
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  return listed
    .split("\n")
    .filter((file) => file !== "" && file !== SEAM_FILE && !ALLOWED.has(file));
}

function readCandidates() {
  return candidateFiles().map((file) => ({
    file,
    text: readFileSync(path.join(root, file), "utf8"),
  }));
}

export function findStale(repo = publishedRepo(), imageNames = publishedImageNames()) {
  const files = readCandidates();
  const context = scanContext(
    repo,
    imageNames,
    files.map(({ text }) => text),
  );
  return files.flatMap(({ file, text }) =>
    staleReferences(text, file, context, !importsSeam(file)).map((hit) => ({
      file,
      ...hit,
      expected: importsSeam(file) ? "an import from @rakazo/core" : hit.expected,
    })),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = publishedRepo();
  const imageNames = publishedImageNames();
  const files = readCandidates();
  const context = scanContext(
    repo,
    imageNames,
    files.map(({ text }) => text),
  );
  const changed = [];
  for (const { file, text } of files.filter(({ file }) => !importsSeam(file))) {
    const next = rewrite(text, file, context);
    if (next !== text) {
      writeFileSync(path.join(root, file), next);
      changed.push(file);
    }
  }
  // A longer or shorter name realigns Markdown tables, so those copies leave formatted.
  const markdown = changed.filter((file) => file.endsWith(".md"));
  if (markdown.length > 0) {
    execFileSync("pnpm", ["exec", "biome", "format", "--write", ...markdown], {
      cwd: root,
      stdio: "ignore",
    });
  }
  console.log(changed.length === 0 ? "Already in step." : changed.join("\n"));
  const code = findStale(repo, imageNames).filter(({ file }) => importsSeam(file));
  for (const { file, line } of code)
    console.error(`${file}:${line} import the seam from @rakazo/core`);
  if (code.length > 0) process.exitCode = 1;
}
