#!/usr/bin/env bash
# Which runs copy their tags to MIRROR_IMAGE_NAMESPACE, without a registry or a workflow run.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

mirror() {
  local ref="$1" namespace="$2"
  : > "$scratch/output"
  GITHUB_REF="$ref" MIRROR_IMAGE_NAMESPACE="$namespace" GITHUB_OUTPUT="$scratch/output" \
    bash "$root/.github/actions/publish-image/mirror-namespace.sh"
  sed -n 's/^namespace=//p' "$scratch/output"
}

[[ "$(mirror refs/heads/main ghcr.io/Example-Legacy/rakazo)" == ghcr.io/example-legacy/rakazo ]] \
  || fail "main does not mirror to the lowercased namespace"
[[ "$(mirror refs/tags/v1.2.3 ghcr.io/example-legacy/rakazo)" == ghcr.io/example-legacy/rakazo ]] \
  || fail "a release tag does not mirror"
for ref in refs/heads/feature refs/pull/7/merge refs/tags/nightly; do
  [[ -z "$(mirror "$ref" ghcr.io/example-legacy/rakazo)" ]] || fail "$ref mirrors"
done
[[ -z "$(mirror refs/heads/main "")" ]] || fail "an unset namespace mirrors"
echo "Mirror namespace smoke passed."
