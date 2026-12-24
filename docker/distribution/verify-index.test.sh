#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
amd="sha256:$(printf '%064d' 1)"
arm="sha256:$(printf '%064d' 2)"
index=$(jq -n --arg amd "$amd" --arg arm "$arm" '{
  schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json",
  manifests: [
    {digest:$amd, platform:{os:"linux",architecture:"amd64"}},
    {digest:$arm, platform:{os:"linux",architecture:"arm64",variant:"v8"}}
  ]}')
printf '%s' "$index" | bash "$here/verify-index.sh" "$amd" "$arm"
if printf '%s' "$index" | bash "$here/verify-index.sh" "$arm" "$amd"; then exit 1; fi
if jq 'del(.manifests[1])' <<<"$index" | bash "$here/verify-index.sh" "$amd" "$arm"; then exit 1; fi
if jq '.manifests += [.manifests[0]]' <<<"$index" | bash "$here/verify-index.sh" "$amd" "$arm"; then exit 1; fi
if jq '.manifests[1].platform.os = "windows"' <<<"$index" | bash "$here/verify-index.sh" "$amd" "$arm"; then exit 1; fi
if printf '%s' "$index" | bash "$here/verify-index.sh" invalid "$arm"; then exit 1; fi
echo "Distribution index tests passed."
