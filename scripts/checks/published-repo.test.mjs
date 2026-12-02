import assert from "node:assert/strict";
import { test } from "node:test";
import { findStale, scanContext, staleReferences } from "../../infra/published-repo.mjs";

test("every copy of the published repository matches packages/core's PUBLISHED_REPO", () => {
  const stale = findStale();
  assert.deepEqual(
    stale.map(({ file, line, found, expected }) => `${file}:${line} ${found} (want ${expected})`),
    [],
    "Run `node infra/published-repo.mjs` and commit the result.",
  );
});

const context = scanContext("Fork/Rakazo", ["app", "updater", "computer"]);
const stale = (lines, file = "docs/guide.md") =>
  staleReferences(lines.join("\n"), file, context).map(({ kind, line, found }) => [
    kind,
    line,
    found,
  ]);

test("images are matched by published image name, never when pinned by digest", () => {
  assert.deepEqual(
    stale([
      "image: ghcr.io/other/rakazo/app:latest",
      "image: ghcr.io/other/rakazo/app@sha256:0123",
      "image: ghcr.io/other/rakazo/app:v1@sha256:0123",
      "image: ghcr.io/other/rakazo/app-extra:1",
      "image: ghcr.io/other/unrelated:1",
    ]),
    [["image", 1, "other/rakazo"]],
  );
});

test("the image names come from the published image list", () => {
  const withWorker = scanContext("Fork/Rakazo", ["app", "worker"]);
  assert.deepEqual(
    staleReferences("ghcr.io/other/rakazo/worker:1", "a.md", withWorker).map(({ kind }) => kind),
    ["image"],
  );
  assert.deepEqual(staleReferences("ghcr.io/other/rakazo/worker:1", "a.md", context), []);
});

test("installer downloads from the repository's infra tree are matched", () => {
  assert.deepEqual(
    stale([
      "curl https://raw.githubusercontent.com/Other/Rakazo/main/infra/compose/install-images.sh",
      "base=https://raw.githubusercontent.com/other/rakazo/vX.Y.Z/infra",
      "https://raw.githubusercontent.com/other/rakazo/main/README.md",
    ]),
    [
      ["download", 1, "Other/Rakazo"],
      ["download", 2, "other/rakazo"],
    ],
  );
});

test("repository sources follow the seam while community links keep naming upstream", () => {
  assert.deepEqual(
    stale([
      "git clone https://github.com/other/rakazo.git",
      "repoUrl: https://github.com/other/rakazo",
      "git@github.com:other/rakazo.git",
      "https://github.com/other/rakazo/issues/new",
      "https://github.com/other/rakazo/stargazers",
      "https://github.com/other/rakazo/releases/download/v1/app.dmg",
      "https://github.com/other/rakazo-fork",
      "https://github.com/other/plugins",
      "https://api.github.com/repos/other/rakazo",
      "https://github.com/example/rakazo.git",
    ]),
    [
      ["repo", 1, "other/rakazo"],
      ["repo", 2, "other/rakazo"],
      ["repo", 3, "other/rakazo"],
    ],
  );
  assert.deepEqual(
    stale(["https://github.com/other/rakazo"], "packages/auth/src/welcome-email.tsx"),
    [],
  );
});
