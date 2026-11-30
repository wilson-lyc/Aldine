#!/usr/bin/env bash
# Build one Aldine image and publish it to the CNB Docker artifact registry.
# All version/tag logic lives in version.sh; this script only orchestrates
# login -> immutable-version guard -> build -> push -> verify.
# A version tag that already exists is SKIPPED, so a same-version retry can
# continue with the artifacts that are still missing.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"

usage() {
  cat <<'EOF'
Usage: scripts/cnb/build-push.sh <artifact-name> <context> <dockerfile> [KEY=VALUE ...]

  artifact-name  non-same-name artifact, e.g. aldine-app or aldine-compiler
  context        docker build context, relative to the repo root (or absolute)
  dockerfile     Dockerfile path, relative to the repo root (or absolute)
  KEY=VALUE      extra --build-arg values (PACKAGES_REFRESH is always the version)

Required env: CNB_REPO_SLUG_LOWERCASE, CNB_TOKEN
Optional env: CNB_DOCKER_REGISTRY (default docker.cnb.cool),
              CNB_TOKEN_USER_NAME (default cnb),
              CNB_HEARTBEAT_INTERVAL (default 30s; emit a progress line during build),
              CNB_DRY_RUN=1 to print the plan without login/build/push (validation only)
EOF
}

[ "$#" -ge 3 ] || { usage >&2; exit 2; }
artifact="$1"
context="$2"
dockerfile="$3"
shift 3

if ! [[ "$artifact" =~ ^[a-z0-9][a-z0-9._-]*$ ]]; then
  echo "build-push.sh: invalid artifact name '$artifact'" >&2
  exit 2
fi

case "$context" in /*) ;; *) context="$repo_root/$context" ;; esac
case "$dockerfile" in /*) ;; *) dockerfile="$repo_root/$dockerfile" ;; esac
[ -d "$context" ] || { echo "build-push.sh: context '$context' is not a directory" >&2; exit 1; }
[ -f "$dockerfile" ] || { echo "build-push.sh: dockerfile '$dockerfile' not found" >&2; exit 1; }

version="$("$script_dir/version.sh" --value)"
registry="${CNB_DOCKER_REGISTRY:-docker.cnb.cool}"
slug="${CNB_REPO_SLUG_LOWERCASE:-}"
[ -n "$slug" ] || { echo "build-push.sh: CNB_REPO_SLUG_LOWERCASE is required" >&2; exit 1; }

# Non-same-name artifact: repo path is the namespace, each component gets its
# own artifact so app and compiler cannot collide in one same-name artifact.
image="${registry}/${slug}/${artifact}"
version_tag="${image}:${version}"
latest_tag="${image}:latest"

heartbeat_interval="${CNB_HEARTBEAT_INTERVAL:-30}"
case "$heartbeat_interval" in
  ''|*[!0-9]*) echo "build-push.sh: CNB_HEARTBEAT_INTERVAL must be a positive integer" >&2; exit 2 ;;
esac
[ "$heartbeat_interval" -gt 0 ] || { echo "build-push.sh: CNB_HEARTBEAT_INTERVAL must be a positive integer" >&2; exit 2; }

build_args=("PACKAGES_REFRESH=${version}")
for arg in "$@"; do
  case "$arg" in
    *=*) build_args+=("$arg") ;;
    *) echo "build-push.sh: build arg must be KEY=VALUE, got '$arg'" >&2; exit 2 ;;
  esac
done

# Kept in one place so dry-run validation can put a fake `docker` on PATH and
# exercise the skip branch with no network access.
version_tag_exists() {
  docker manifest inspect "$version_tag" >/dev/null 2>&1
}

skip_existing() {
  printf '[skip] %s already exists; version tags are immutable and are never overwritten.\n' "$version_tag"
  printf '[skip] %s is already published at %s: skipping its build and push, continuing with the other artifacts.\n' "$artifact" "$version"
  printf '[skip] To republish %s, bump package.json to a new version.\n' "$artifact"
}

# tlmgr downloads large TeX Live packages with no stdout for a long time, which
# trips CNB's no-output watchdog. Emit a heartbeat while docker build runs.
# The TERM trap inside the subshell kills its own sleep so stop_heartbeat is
# clean; the EXIT trap covers build failures under `set -e` too.
heartbeat_pid=""
start_heartbeat() {
  (
    child=""
    trap 'kill "$child" 2>/dev/null || true; exit 0' TERM
    while :; do
      sleep "$heartbeat_interval" &
      child=$!
      wait "$child" 2>/dev/null || true
      printf '[heartbeat] building %s (%s) ...\n' "$artifact" "$version"
    done
  ) &
  heartbeat_pid=$!
}

stop_heartbeat() {
  [ -n "$heartbeat_pid" ] || return 0
  kill "$heartbeat_pid" 2>/dev/null || true
  wait "$heartbeat_pid" 2>/dev/null || true
  heartbeat_pid=""
}

if [ "${CNB_DRY_RUN:-0}" = "1" ]; then
  printf '[dry-run] version=%s\n' "$version"
  printf '[dry-run] image=%s\n' "$image"
  printf '[dry-run] docker login %s -u %s -p <CNB_TOKEN>\n' "$registry" "${CNB_TOKEN_USER_NAME:-cnb}"
  printf '[dry-run] guard: skip this artifact if %s already exists (version tags are immutable)\n' "$version_tag"
  # A fake `docker` CLI on PATH simulates an existing tag. Without a CLI the
  # dry-run assumes the tag is absent and only prints the plan.
  if command -v docker >/dev/null 2>&1 && version_tag_exists; then
    skip_existing
    exit 0
  fi
  printf '[dry-run] heartbeat: every %ss "[heartbeat] building ..." during docker build\n' "$heartbeat_interval"
  printf '[dry-run] docker build --progress=plain'
  for arg in "${build_args[@]}"; do printf ' --build-arg %q' "$arg"; done
  printf ' -t %q -t %q -f %q %q\n' "$version_tag" "$latest_tag" "$dockerfile" "$context"
  printf '[dry-run] docker push %s\n' "$version_tag"
  printf '[dry-run] docker push %s\n' "$latest_tag"
  exit 0
fi

token="${CNB_TOKEN:-}"
[ -n "$token" ] || { echo "build-push.sh: CNB_TOKEN is required" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "build-push.sh: docker CLI not found" >&2; exit 1; }

echo "Logging in to $registry"
docker login "$registry" -u "${CNB_TOKEN_USER_NAME:-cnb}" -p "$token" >/dev/null

# Version tags are immutable. If the tag already resolves, skip this artifact
# instead of failing so the rest of the pipeline can build what is missing.
if version_tag_exists; then
  skip_existing
  exit 0
fi

build_cmd=(docker build --progress=plain)
for arg in "${build_args[@]}"; do build_cmd+=(--build-arg "$arg"); done
build_cmd+=(-t "$version_tag" -t "$latest_tag" -f "$dockerfile" "$context")

echo "Building $version_tag (docker build --progress=plain, heartbeat every ${heartbeat_interval}s)"
start_heartbeat
trap stop_heartbeat EXIT
"${build_cmd[@]}"
stop_heartbeat

docker push "$version_tag"
docker push "$latest_tag"

docker manifest inspect "$version_tag" >/dev/null || { echo "build-push.sh: verify failed for $version_tag" >&2; exit 1; }
docker manifest inspect "$latest_tag" >/dev/null || { echo "build-push.sh: verify failed for $latest_tag" >&2; exit 1; }
echo "Published $version_tag and $latest_tag"
