#!/usr/bin/env bash
# ADR-0018 §7 (#231): the contained queue reaches the engine's Docker API as
# the runtime user only through the socket's group, and nothing else does.
# Credential-free; containers run with --network none and are removed.
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "Usage: $0 <local-runtime-image>" >&2
  exit 2
fi
image=$1
socket=/var/run/docker.sock
hardened=(--rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true)
mount="type=bind,source=$socket,target=/run/docker.sock,readonly"
docker run "${hardened[@]}" --entrypoint docker "$image" --version
docker run "${hardened[@]}" --entrypoint docker "$image" compose version

answer=$(docker run "${hardened[@]}" --mount "$mount" --entrypoint stat "$image" -c '%g %F' /run/docker.sock)
group=${answer%% *}
[[ "$answer" =~ ^[0-9]+\ socket$ ]] || { echo "unexpected socket: $answer" >&2; exit 1; }
echo "engine socket group in containers: $group"

# Without the group the runtime user can't use the API.
if docker run "${hardened[@]}" --mount "$mount" --entrypoint docker "$image" \
  --host unix:///run/docker.sock version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  echo "runtime user reached the Docker API without the socket group" >&2
  exit 1
fi
echo "PASS: no Docker API without the socket group"

version=$(docker run "${hardened[@]}" --group-add "$group" --mount "$mount" --entrypoint docker "$image" \
  --host unix:///run/docker.sock version --format '{{.Server.Version}}')
echo "PASS: queue-shaped container reaches engine $version through group $group"
