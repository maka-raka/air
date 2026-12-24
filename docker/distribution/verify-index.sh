#!/usr/bin/env bash
# Verify a registry index's exact set of tested platform manifest digests.
set -euo pipefail
if [[ $# != 2 ]]; then
  echo "Usage: $0 <amd64-manifest-digest> <arm64-manifest-digest> (index JSON on stdin)" >&2
  exit 2
fi
[[ "$1" =~ ^sha256:[a-f0-9]{64}$ && "$2" =~ ^sha256:[a-f0-9]{64}$ && "$1" != "$2" ]]
jq -e --arg amd "$1" --arg arm "$2" '
  .schemaVersion == 2 and
  (.mediaType == "application/vnd.oci.image.index.v1+json" or
   .mediaType == "application/vnd.docker.distribution.manifest.list.v2+json") and
  (.manifests | length == 2) and
  ([.manifests[] | select(.platform.os == "linux" and
    .platform.architecture == "amd64" and .digest == $amd)] | length == 1) and
  ([.manifests[] | select(.platform.os == "linux" and
    .platform.architecture == "arm64" and .digest == $arm)] | length == 1)
' >/dev/null
