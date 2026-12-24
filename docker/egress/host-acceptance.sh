#!/usr/bin/env bash
# Credential-free first-stage acceptance on the current Docker context.
set -euo pipefail

if [[ $# != 5 ]]; then
  echo "Usage: $0 <trusted-local-air-image> <agent-subnet> <agent-proxy-ip> <registry-subnet> <registry-proxy-ip>" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="$(docker image inspect --format '{{.Id}}' "$1")"
agent_subnet=$2 agent_ip=$3 registry_subnet=$4 registry_ip=$5
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
[[ "$agent_subnet" != "$registry_subnet" && "$agent_ip" != "$registry_ip" ]]

# This records only platform and version, not context names, paths or env.
printf 'AIR Docker host acceptance (credential-free egress only)\n'
printf 'client_platform=%s\n' "$(uname -s)"
docker version --format 'engine={{.Server.Version}} os={{.Server.Os}} arch={{.Server.Arch}}'
docker compose version --short

# Unique names and explicit subnets: Docker rejects overlapping allocations.
unique_dir="$(mktemp -d "${TMPDIR:-/tmp}/air-acceptance.XXXXXXXX")"
suffix="$(basename "$unique_dir")"
rmdir "$unique_dir"
# The directory is only a source of a unique name and contains no data.
# Reuse the generated name, never touch a pre-existing Docker resource.
agent_network="$suffix-agent"
registry_network="$suffix-registry"
agent_created=false
registry_created=false
cleanup() {
  code=$?
  trap - EXIT
  if [[ "$registry_created" == true ]]; then
    docker rm -fv "$registry_network-proxy" >/dev/null 2>&1 || code=1
    docker network rm "$registry_network" >/dev/null 2>&1 || code=1
  fi
  if [[ "$agent_created" == true ]]; then
    docker rm -fv "$agent_network-proxy" >/dev/null 2>&1 || code=1
    docker network rm "$agent_network" >/dev/null 2>&1 || code=1
  fi
  if [[ "$code" != 0 ]]; then
    echo "FAIL: egress acceptance or cleanup; do not treat this host as accepted." >&2
  else
    echo "PASS: credential-free egress probes and cleanup."
  fi
  echo "NOT TESTED: macOS host services, broker socket/UID mapping, live credentials, sandbox and full operator acceptance."
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

bash "$script_dir/start.sh" "$agent_network" "$agent_subnet" "$agent_ip" agent "$image" >/dev/null
agent_created=true
bash "$script_dir/start.sh" "$registry_network" "$registry_subnet" "$registry_ip" registry "$image" >/dev/null
registry_created=true

bash "$script_dir/smoke.sh" "$agent_network" "$agent_ip" "$image" agent "$registry_ip"
echo "PASS: agent profile, direct egress and cross-profile access denied"
bash "$script_dir/smoke.sh" "$registry_network" "$registry_ip" "$image" registry "$agent_ip"
echo "PASS: registry profile, direct egress and cross-profile access denied"
