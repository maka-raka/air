#!/usr/bin/env bash
# The contained push broker's git steps inside the runtime image (#195).
# Credential-free, no network.
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "Usage: $0 <local-runtime-image>" >&2
  exit 2
fi
image=$1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

docker run --rm --pull never --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,source=$here/push-git-smoke.mjs,target=/smoke/push-git-smoke.mjs,readonly" \
  --entrypoint node "$image" /smoke/push-git-smoke.mjs
echo "PASS: push broker git steps in the runtime image"
