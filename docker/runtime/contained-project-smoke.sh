#!/usr/bin/env bash
# ADR-0018 (#231): the contained project from the supervisor's side on a real
# engine: secret staging, the real roles plan and the push broker. The driver
# runs in the runtime image; the work directory keeps its host path, so the
# plan's secret files resolve for the engine. Credential-free.
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "Usage: $0 <local-runtime-image>" >&2
  exit 2
fi
image=$1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A fresh name: Docker Desktop refuses mounts beneath a recreated directory.
outer="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/air-contained.XXXXXXXX")" && pwd -P)"
trap 'rm -rf "$outer"' EXIT
work="$outer/staging"
mkdir -m 0700 "$work"
socket=/var/run/docker.sock
mount="type=bind,source=$socket,target=/run/docker.sock,readonly"
hardened=(--rm --pull never --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true)
group=$(docker run "${hardened[@]}" --mount "$mount" --entrypoint stat "$image" -c %g /run/docker.sock)

# The driver writes the staging directory as the host user, like the CLI.
docker run "${hardened[@]}" --user "$(id -u):$(id -g)" --group-add "$group" --mount "$mount" \
  --mount "type=bind,source=$work,target=$work" \
  --mount "type=bind,source=$here/contained-project-smoke.mjs,target=/smoke/contained-project-smoke.mjs,readonly" \
  -e AIR_RUNTIME_IMAGE="$image" -e AIR_SMOKE_WORK="$work" -e AIR_SMOKE_SOCKET_GROUP="$group" -e HOME=/tmp \
  --entrypoint node "$image" /smoke/contained-project-smoke.mjs
echo "PASS: contained project on this engine"
