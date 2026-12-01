#!/usr/bin/env bash
# Mirror one prebuilt Aldine image from GHCR into the CNB Docker artifact
# registry. Version comes only from package.json via version.sh. Both the
# version tag and the moving latest tag are pushed on every sync, so bumping
# package.json makes the next sync move latest to the new version.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: scripts/cnb/sync-image.sh <artifact-name>

Env:
  CNB_REPO_SLUG_LOWERCASE  required, e.g. wilson-lyc/aldine
  CNB_TOKEN                required for push
  CNB_TOKEN_USER_NAME      default cnb
  CNB_DOCKER_REGISTRY      default docker.cnb.cool
  GHCR_REGISTRY            default ghcr.io
  GHCR_OWNER               default wilson-lyc
  GHCR_TOKEN               optional; log in to GHCR when set (private images)
  GHCR_USER                default cnb (GHCR login user when GHCR_TOKEN is set)
  CNB_HEARTBEAT_INTERVAL   default 30s, progress line during docker pull
  CNB_DRY_RUN=1            print the plan only; no login/pull/tag/push
EOF
}

[ "$#" -ge 1 ] || { usage >&2; exit 2; }
artifact="$1"; shift
if ! [[ "$artifact" =~ ^[a-z0-9][a-z0-9._-]*$ ]]; then
  echo "sync-image.sh: invalid artifact name '$artifact'" >&2
  exit 2
fi

version="$("$script_dir/version.sh" --value)"
cnb_reg="${CNB_DOCKER_REGISTRY:-docker.cnb.cool}"
slug="${CNB_REPO_SLUG_LOWERCASE:-}"
[ -n "$slug" ] || { echo "sync-image.sh: CNB_REPO_SLUG_LOWERCASE is required" >&2; exit 1; }
ghcr_reg="${GHCR_REGISTRY:-ghcr.io}"
ghcr_owner="${GHCR_OWNER:-wilson-lyc}"

src="${ghcr_reg}/${ghcr_owner}/${artifact}:${version}"
dst="${cnb_reg}/${slug}/${artifact}"
dst_version="${dst}:${version}"
dst_latest="${dst}:latest"

heartbeat_interval="${CNB_HEARTBEAT_INTERVAL:-30}"
case "$heartbeat_interval" in
  ''|*[!0-9]*) echo "sync-image.sh: CNB_HEARTBEAT_INTERVAL must be a positive integer" >&2; exit 2 ;;
esac
[ "$heartbeat_interval" -gt 0 ] || { echo "sync-image.sh: CNB_HEARTBEAT_INTERVAL must be a positive integer" >&2; exit 2; }

if [ "${CNB_DRY_RUN:-0}" = "1" ]; then
  printf '[dry-run] version=%s\n' "$version"
  printf '[dry-run] src=%s\n' "$src"
  printf '[dry-run] docker login %s -u %s -p <CNB_TOKEN>\n' "$cnb_reg" "${CNB_TOKEN_USER_NAME:-cnb}"
  if [ -n "${GHCR_TOKEN:-}" ]; then
    printf '[dry-run] docker login %s -u %s -p <GHCR_TOKEN>\n' "$ghcr_reg" "${GHCR_USER:-cnb}"
  fi
  printf '[dry-run] docker pull %s (heartbeat every %ss)\n' "$src" "$heartbeat_interval"
  printf '[dry-run] docker tag %s -> %s and %s\n' "$src" "$dst_version" "$dst_latest"
  printf '[dry-run] docker push %s\n' "$dst_version"
  printf '[dry-run] docker push %s\n' "$dst_latest"
  printf '[dry-run] verify both tags with docker manifest inspect\n'
  exit 0
fi

command -v docker >/dev/null 2>&1 || { echo "sync-image.sh: docker CLI not found" >&2; exit 1; }
token="${CNB_TOKEN:-}"
[ -n "$token" ] || { echo "sync-image.sh: CNB_TOKEN is required" >&2; exit 1; }

echo "Logging in to $cnb_reg"
docker login "$cnb_reg" -u "${CNB_TOKEN_USER_NAME:-cnb}" -p "$token" >/dev/null
if [ -n "${GHCR_TOKEN:-}" ]; then
  echo "Logging in to $ghcr_reg"
  printf '%s' "$GHCR_TOKEN" | docker login "$ghcr_reg" -u "${GHCR_USER:-cnb}" --password-stdin >/dev/null
fi

# A ~5 GB pull can go silent and trip CNB's no-output watchdog. The subshell's
# TERM trap kills its own sleep so stop_heartbeat never leaves an orphan.
heartbeat_pid=""
start_heartbeat() {
  (
    child=""
    trap 'kill "$child" 2>/dev/null || true; exit 0' TERM
    while :; do
      sleep "$heartbeat_interval" &
      child=$!
      wait "$child" 2>/dev/null || true
      printf '[heartbeat] pulling %s (%s) ...\n' "$artifact" "$version"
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

echo "Pulling $src (heartbeat every ${heartbeat_interval}s)"
start_heartbeat
trap stop_heartbeat EXIT
docker pull "$src"
stop_heartbeat

docker tag "$src" "$dst_version"
docker tag "$src" "$dst_latest"
docker push "$dst_version"
docker push "$dst_latest"

docker manifest inspect "$dst_version" >/dev/null || { echo "sync-image.sh: verify failed for $dst_version" >&2; exit 1; }
docker manifest inspect "$dst_latest"  >/dev/null || { echo "sync-image.sh: verify failed for $dst_latest" >&2; exit 1; }
echo "Synced $src -> $dst_version and $dst_latest"
