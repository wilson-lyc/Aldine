#!/usr/bin/env bash
# Build one Aldine image and publish it to the CNB Docker artifact registry.
# All version/tag logic lives in version.sh; this script only orchestrates
# login -> immutable-version guard -> build -> push -> verify.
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
              CNB_DRY_RUN=1 to print the plan without network/build (validation only)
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

build_args=("PACKAGES_REFRESH=${version}")
for arg in "$@"; do
  case "$arg" in
    *=*) build_args+=("$arg") ;;
    *) echo "build-push.sh: build arg must be KEY=VALUE, got '$arg'" >&2; exit 2 ;;
  esac
done

if [ "${CNB_DRY_RUN:-0}" = "1" ]; then
  printf '[dry-run] version=%s\n' "$version"
  printf '[dry-run] image=%s\n' "$image"
  printf '[dry-run] docker login %s -u %s -p <CNB_TOKEN>\n' "$registry" "${CNB_TOKEN_USER_NAME:-cnb}"
  printf '[dry-run] guard: refuse if %s already exists\n' "$version_tag"
  printf '[dry-run] docker build'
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

# Version tags are immutable: if the tag already resolves, stop before building.
if docker manifest inspect "$version_tag" >/dev/null 2>&1; then
  echo "build-push.sh: $version_tag already exists; version tags are immutable. Bump package.json and cut a new version." >&2
  exit 1
fi

build_cmd=(docker build)
for arg in "${build_args[@]}"; do build_cmd+=(--build-arg "$arg"); done
build_cmd+=(-t "$version_tag" -t "$latest_tag" -f "$dockerfile" "$context")
"${build_cmd[@]}"

docker push "$version_tag"
docker push "$latest_tag"

docker manifest inspect "$version_tag" >/dev/null || { echo "build-push.sh: verify failed for $version_tag" >&2; exit 1; }
docker manifest inspect "$latest_tag" >/dev/null || { echo "build-push.sh: verify failed for $latest_tag" >&2; exit 1; }
echo "Published $version_tag and $latest_tag"
