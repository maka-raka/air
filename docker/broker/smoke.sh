#!/usr/bin/env bash
# No real GitHub credentials, publication or network access.
set -euo pipefail

root="$(mktemp -d)"
cleanup() {
  docker rm -f air-broker-ci >/dev/null 2>&1 || true
  sudo rm -rf "$root"
}
trap cleanup EXIT
uid="$(docker run --rm --entrypoint id air:ci -u)"
gid="$(docker run --rm --entrypoint id air:ci -g)"
test "$uid" = "$(docker run --rm --entrypoint id air-agent:ci -u)"
mkdir -m 700 "$root"/{socket,ingress,quarantine,approvals}
sudo chown -R "$uid:$gid" "$root"

# Generate disposable keys. Only the broker receives them. No GitHub calls
# are possible because the broker is started with --network none.
AIR_OPERATOR_PUBLIC_KEY="$(openssl genpkey -algorithm ED25519 | openssl pkey -pubout -outform DER | base64 -w0)" \
AIR_GITHUB_APP_PRIVATE_KEY_PEM="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)" \
docker run -d --name air-broker-ci --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,source=$root,target=/broker" \
  -e AIR_REPOSITORY=fixture/project -e AIR_PUSH_REPOSITORY_ID=42 \
  -e AIR_PUSH_READ_TOKEN=fixture -e AIR_GITHUB_APP_ID=1 \
  -e AIR_GITHUB_APP_INSTALLATION_ID=2 \
  -e AIR_OPERATOR_PUBLIC_KEY -e AIR_GITHUB_APP_PRIVATE_KEY_PEM \
  -e AIR_PUSH_SOCKET_DIR=/broker/socket -e AIR_PUSH_INGRESS_DIR=/broker/ingress \
  -e AIR_PUSH_QUARANTINE_DIR=/broker/quarantine -e AIR_PUSH_APPROVAL_DIR=/broker/approvals \
  --entrypoint node air:ci /opt/air/dist/src/delivery/composition/trusted-broker-cli.js

export AIR_PUSH_SOCKET_HOST="$root/socket/push.sock"
export AIR_PUSH_REPOSITORY_ID=42
for _ in {1..50}; do
  if sudo test -S "$AIR_PUSH_SOCKET_HOST" && [[ "$(sudo stat -c %a "$AIR_PUSH_SOCKET_HOST")" = 600 ]]; then break; fi
  sleep 0.2
done
sudo test -S "$AIR_PUSH_SOCKET_HOST"
test "$(sudo stat -c %a "$AIR_PUSH_SOCKET_HOST")" = 600
docker tag air-agent:ci air-agent:local
compose=(docker compose -f compose.yaml -f compose.broker.yaml --profile agent)
"${compose[@]}" config --format json | jq -e '
  .services.agent.volumes |
  map(select(.target == "/run/air-push.sock")) |
  length == 1 and .[0].read_only and (.[0].bind.create_host_path == false)
'

# The unprivileged agent can connect to the single read-only socket mount,
# but cannot see broker directories or its credentials.
"${compose[@]}" run --rm --no-deps --entrypoint node agent -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const http = require("node:http");
  assert.equal(process.env.AIR_PUSH_REPOSITORY_ID, "42");
  assert.equal(process.env.AIR_PUSH_SOCKET, "/run/air-push.sock");
  assert.ok(fs.statSync(process.env.AIR_PUSH_SOCKET).isSocket());
  assert.ok(!fs.existsSync("/broker"));
  for (const name of ["AIR_PUSH_READ_TOKEN", "AIR_GITHUB_APP_PRIVATE_KEY_PEM", "AIR_OPERATOR_SIGNING_KEY"])
    assert.equal(process.env[name], undefined);
  const request = http.get({socketPath: process.env.AIR_PUSH_SOCKET, path: "/v1/push"}, response => {
    response.resume();
    assert.equal(response.statusCode, 405);
  });
  request.setTimeout(5000, () => request.destroy(new Error("socket timeout")));
'

# A missing socket never turns into a host directory.
missing="$root/socket/missing.sock"
if AIR_PUSH_SOCKET_HOST="$missing" "${compose[@]}" run --rm --no-deps --entrypoint true agent; then
  echo "missing socket was accepted" >&2
  exit 1
fi
if sudo test -e "$missing"; then
  echo "missing socket path was created" >&2
  exit 1
fi

# Graceful termination closes the listener. Recreate agents after restart.
docker stop -t 10 air-broker-ci >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' air-broker-ci)" = 0
