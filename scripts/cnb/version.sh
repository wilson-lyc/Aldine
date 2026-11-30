#!/usr/bin/env bash
# Single source of truth for the version published by the CNB pipeline.
# Reads package.json; never carries a hardcoded copy of the version.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/cnb/version.sh [--value] [--no-tag-check]

  Reads version from package.json and validates the X.Y.Z format.
  By default, if HEAD carries a v<version> git tag, checks that it agrees
  with package.json (drift means the CNB image and the release disagree).

  Default output is shell assignments, safe to eval/source:
    ALDINE_VERSION=1.26.0

  --value        print only the bare version (for command substitution)
  --no-tag-check skip the git tag consistency check
EOF
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mode="env"
check_tag=1

while [ "$#" -gt 0 ]; do
  case "$1" in
    --value) mode="value" ;;
    --no-tag-check) check_tag=0 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "version.sh: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

pkg="$repo_root/package.json"
if [ ! -f "$pkg" ]; then
  echo "version.sh: package.json not found at $pkg" >&2
  exit 1
fi

# node is the authority for JSON; the sed fallback keeps the script usable in
# a minimal shell without node (the value is still validated below).
if command -v node >/dev/null 2>&1; then
  version="$(node -e 'process.stdout.write(String(require(process.argv[1]).version || ""))' "$pkg")"
else
  version="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg" | head -n 1)"
fi

if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "version.sh: package.json version '$version' is not X.Y.Z" >&2
  exit 1
fi

if [ "$check_tag" = 1 ] && command -v git >/dev/null 2>&1 \
  && git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  head_tags="$(git -C "$repo_root" tag --points-at HEAD 2>/dev/null || true)"
  while IFS= read -r tag; do
    [ -n "$tag" ] || continue
    case "$tag" in
      v*)
        tag_version="${tag#v}"
        if [ "$tag_version" != "$version" ]; then
          echo "version.sh: HEAD is tagged '$tag' but package.json says '$version'; refusing version drift" >&2
          exit 1
        fi
        ;;
      *)
        echo "version.sh: ignoring non-version tag '$tag' on HEAD" >&2
        ;;
    esac
  done <<< "$head_tags"
fi

# CNB sets CNB_BRANCH to the tag name and CNB_IS_TAG=true on tag_push, even
# when the checkout has no local tags (e.g. a shallow clone). Check that too.
if [ "$check_tag" = 1 ] && [ "${CNB_IS_TAG:-}" = "true" ] && [ -n "${CNB_BRANCH:-}" ]; then
  case "$CNB_BRANCH" in
    v*)
      if [ "${CNB_BRANCH#v}" != "$version" ]; then
        echo "version.sh: pushing tag '$CNB_BRANCH' but package.json says '$version'; refusing version drift" >&2
        exit 1
      fi
      ;;
  esac
fi

case "$mode" in
  value) printf '%s\n' "$version" ;;
  env) printf 'ALDINE_VERSION=%q\n' "$version" ;;
esac
