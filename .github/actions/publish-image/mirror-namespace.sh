#!/usr/bin/env bash
# Names the namespace this run copies its tags to, or nothing. Only main and release tags publish
# there, so only they receive its token; unset MIRROR_IMAGE_NAMESPACE (forks) mirrors nothing.
set -euo pipefail
namespace=""
case "${GITHUB_REF:?}" in
  refs/heads/main | refs/tags/v*) namespace="${MIRROR_IMAGE_NAMESPACE:-}" ;;
esac
# Image names must be lowercase; an owner or repository name may not be.
echo "namespace=${namespace,,}" >> "${GITHUB_OUTPUT:?}"
