#!/usr/bin/env bash
# ADR-0018 (#231): the contained lifecycle against a real engine. The driver
# runs inside the runtime image as the queue would; credential-free.
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "Usage: $0 <local-runtime-image>" >&2
  exit 2
fi
image=$1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
socket=/var/run/docker.sock
mount="type=bind,source=$socket,target=/run/docker.sock,readonly"
hardened=(--rm --pull never --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true)
group=$(docker run "${hardened[@]}" --mount "$mount" --entrypoint stat "$image" -c %g /run/docker.sock)

docker run "${hardened[@]}" --group-add "$group" --mount "$mount" \
  --mount "type=bind,source=$here/lifecycle-smoke.mjs,target=/smoke/lifecycle-smoke.mjs,readonly" \
  -e AIR_RUNTIME_IMAGE="$image" -e HOME=/tmp \
  --entrypoint node "$image" /smoke/lifecycle-smoke.mjs
echo "PASS: contained lifecycle on this engine"
