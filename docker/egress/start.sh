#!/usr/bin/env bash
# Run exclusively on the trusted Docker operator host with a trusted local AIR image.
set -euo pipefail
if [[ $# != 5 ]]; then
  echo "Usage: $0 <network> <subnet> <proxy-ip> <registry|agent> <local-air-image>" >&2
  exit 2
fi
network=$1 subnet=$2 ip=$3 profile=$4 image=$5
[[ "$network" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$ ]]
[[ "$profile" = registry || "$profile" = agent ]]
proxy="$network-proxy"
docker image inspect "$image" >/dev/null
docker network create --internal --ipv6=false \
  --opt com.docker.network.bridge.gateway_mode_ipv4=isolated \
  --subnet "$subnet" "$network" >/dev/null
created=false
cleanup() {
  if [[ "$created" = true ]]; then docker rm -fv "$proxy" >/dev/null 2>&1 || true; fi
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker create --name "$proxy" --pull never --network bridge --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true --init \
  --sysctl net.ipv4.ip_forward=0 --pids-limit 64 --memory 128m --cpus 1 \
  --label "air.egress.profile=$profile" \
  --entrypoint node "$image" /opt/air/dist/src/delivery/composition/egress-proxy-cli.js "$profile" "$ip" >/dev/null
created=true
docker network connect --ip "$ip" "$network" "$proxy"
docker start "$proxy" >/dev/null
for _ in {1..30}; do
  if docker exec "$proxy" node -e 'const s=require("node:net").connect(3128,process.argv[1]); s.on("connect",()=>s.end()); s.on("error",()=>process.exit(1)); s.setTimeout(1000,()=>process.exit(1))' "$ip" >/dev/null 2>&1; then
    trap - EXIT
    printf 'http://%s:3128\n' "$ip"
    exit 0
  fi
  sleep 1
done
echo "Egress proxy did not become ready" >&2
exit 1
