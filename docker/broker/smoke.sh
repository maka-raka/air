#!/usr/bin/env bash
# No real GitHub credentials, publication or network access.
set -euo pipefail

root="$(mktemp -d)"
plan="$(mktemp)"
cleanup() {
  docker rm -fv air-broker-ci air-command-ci air-broker-egress-ci-proxy >/dev/null 2>&1 || true
  docker network rm air-broker-egress-ci >/dev/null 2>&1 || true
  rm -f "$plan"
  sudo rm -rf "$root"
}
trap cleanup EXIT
uid="$(docker run --rm --entrypoint id air:ci -u)"
gid="$(docker run --rm --entrypoint id air:ci -g)"
test "$uid" = "$(docker run --rm --entrypoint id air-agent:ci -u)"
mkdir -m 700 "$root"/{socket,ingress,quarantine,approvals,commands}
sudo chown -R "$uid:$gid" "$root"

# Generate disposable keys. Only the broker receives them. No GitHub calls
# are possible because the broker is started with --network none.
AIR_OPERATOR_PUBLIC_KEY="$(openssl genpkey -algorithm ED25519 | openssl pkey -pubout -outform DER | base64 -w0)" \
AIR_PUSH_APPROVER_PUBLIC_KEY="$(openssl genpkey -algorithm ED25519 | openssl pkey -pubout -outform DER | base64 -w0)" \
AIR_GITHUB_APP_PRIVATE_KEY_PEM="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)" \
docker run -d --name air-broker-ci --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,source=$root,target=/broker" \
  -e AIR_REPOSITORY=fixture/project -e AIR_PUSH_REPOSITORY_ID=42 \
  -e AIR_PUSH_READ_TOKEN=fixture -e AIR_GITHUB_APP_ID=1 \
  -e AIR_GITHUB_APP_INSTALLATION_ID=2 \
  -e AIR_OPERATOR_PUBLIC_KEY -e AIR_PUSH_APPROVER_PUBLIC_KEY -e AIR_GITHUB_APP_PRIVATE_KEY_PEM \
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
  length == 1 and .[0].type == "bind" and .[0].read_only == true and
  ((.[0].bind // {}) | (has("create_host_path") | not) or .create_host_path == false)
'
# Older Compose serializers omit an explicit false. The source YAML is
# unchanged; runtime tests below require that missing paths are not created.

# The unprivileged agent can connect to the single read-only socket mount,
# but cannot see broker directories or its credentials.
"${compose[@]}" run --rm --no-deps --entrypoint node agent -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const http = require("node:http");
  assert.equal(process.env.AIR_PUSH_REPOSITORY_ID, "42");
  assert.equal(process.env.AIR_PUSH_SOCKET, "/run/air-push.sock");
  assert.ok(fs.statSync(process.env.AIR_PUSH_SOCKET).isSocket());
  const mount = fs.readFileSync("/proc/self/mountinfo","utf8").split("\n")
    .map(line => line.split(" ")).find(fields => fields[4] === process.env.AIR_PUSH_SOCKET);
  assert.ok(mount && mount[5].split(",").includes("ro"), "socket mount must be read-only");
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
if out=$(AIR_PUSH_SOCKET_HOST="$missing" "${compose[@]}" run --rm --no-deps --entrypoint true agent 2>&1); then
  echo "missing socket was accepted" >&2
  exit 1
fi
if sudo test -e "$missing"; then
  echo "missing socket path was created" >&2
  exit 1
fi
grep -Fq "$missing" <<<"$out"
grep -qiE "bind source path does not exist|no such file or directory" <<<"$out"

# Start the actual command transport with an isolated fixture command port.
docker run -d --name air-command-ci --network none --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --mount "type=bind,source=$root,target=/broker" \
  --entrypoint node air:ci --input-type=module -e '
    import { TrustedAgentCommandSocketServer } from "/opt/air/dist/src/delivery/composition/trusted-agent-command-socket-server.js";
    const server = new TrustedAgentCommandSocketServer("/broker/commands", {
      execute: async () => ({text: "fixture", exitCode: 0})
    }, {kind: "command", repositoryId: 42, issue: 42});
    await server.start();
    process.once("SIGTERM", () => void server.stop());
  '
export AIR_AGENT_COMMAND_SOCKET_HOST="$root/commands/commands.sock"
for _ in {1..50}; do
  if sudo test -S "$AIR_AGENT_COMMAND_SOCKET_HOST" && [[ "$(sudo stat -c %a "$AIR_AGENT_COMMAND_SOCKET_HOST")" = 600 ]]; then break; fi
  sleep 0.2
done
sudo test -S "$AIR_AGENT_COMMAND_SOCKET_HOST"
test "$(sudo stat -c %a "$AIR_AGENT_COMMAND_SOCKET_HOST")" = 600

# Poison the legacy inputs: the standalone service must not read them.
printf '%s\n' 'AIR_AGENT_TOKEN=legacy-write' 'AIR_AGENT_SIGNING_KEY=legacy-key' > .env.air.agent
export AIR_REPOSITORY=fixture/project AIR_AGENT_LOGIN=agent
export AIR_AGENT_CHECKOUT_TOKEN=read-only-fixture
export AIR_AGENT_CHECKOUT_EXPIRES_AT="$(($(date +%s) + 1800))"
export ANTHROPIC_API_KEY=fixture
export AIR_CHECKOUT_APP_PRIVATE_KEY_PEM=trusted-key AIR_AGENT_TOKEN=host-write
export AIR_AGENT_SIGNING_KEY=host-key GH_TOKEN=host-gh
bash docker/egress/start.sh air-broker-egress-ci 172.30.42.0/24 172.30.42.2 agent air:ci >/dev/null
bash docker/egress/smoke.sh air-broker-egress-ci 172.30.42.2 air:ci agent
export AIR_BROKER_EGRESS_NETWORK=air-broker-egress-ci
export AIR_BROKER_EGRESS_PROXY=http://172.30.42.2:3128
broker_compose=(docker compose --env-file /dev/null -f compose.broker-only.yaml)
# Validate the generated digest-pinned preview on the native Compose engine.
# No registry access or container start: the digest is purely synthetic.
docker run --rm --network none --entrypoint node air:ci --input-type=module -e '
  import { BrokerComposePlan } from "/opt/air/dist/src/delivery/adapters/local/broker-compose-plan.js";
  const lock = {schemaVersion: 1, project: {name: "air-" + "a".repeat(24), repository: "fixture/project"},
    release: {agent: "ghcr.io/maka-raka/air-agent@sha256:" + "b".repeat(64)}};
  console.log(new BrokerComposePlan().render(lock));
' > "$plan"
managed=$(docker compose --env-file /dev/null -f "$plan" --profile broker-only config --format json)
reference=$("${broker_compose[@]}" config --format json)
jq -e --arg name "air-aaaaaaaaaaaaaaaaaaaaaaaa" --arg digest "ghcr.io/maka-raka/air-agent@sha256:$(printf 'b%.0s' {1..64})" '
  .name == $name and
  (.services | keys == ["broker-agent"]) and
  (.services["broker-agent"] | .image == $digest and .pull_policy == "never" and
    .profiles == ["broker-only"] and (has("build") | not))
' <<<"$managed" >/dev/null
# Aside from deliberate distribution/project differences, resolved service
# and external network must match the existing reviewed broker-only topology.
filter='{service: (.services["broker-agent"] | del(.build, .image, .profiles, .pull_policy)), networks: .networks}'
test "$(jq -cS "$filter" <<<"$managed")" = "$(jq -cS "$filter" <<<"$reference")"

"${broker_compose[@]}" run --rm --no-deps --entrypoint node broker-agent -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const http = require("node:http");
  assert.equal(process.env.AIR_AGENT_AUTH_MODE, "broker-only");
  assert.equal(process.env.AIR_AGENT_CHECKOUT_TOKEN, "read-only-fixture");
  assert.equal(process.env.AIR_PUSH_REPOSITORY_ID, "42");
  for (const name of ["AIR_AGENT_TOKEN", "AIR_AGENT_SIGNING_KEY", "GH_TOKEN",
    "GITHUB_TOKEN", "AIR_PUSH_READ_TOKEN", "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
    "AIR_GITHUB_APP_PRIVATE_KEY_PEM", "AIR_OPERATOR_SIGNING_KEY"])
    assert.equal(process.env[name], undefined);
  assert.ok(!fs.existsSync("/broker"));
  assert.ok(!fs.existsSync("/var/run/docker.sock"));
  const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")
    .map(line => line.split(" "));
  for (const path of [process.env.AIR_PUSH_SOCKET, process.env.AIR_AGENT_COMMAND_SOCKET]) {
    assert.ok(fs.statSync(path).isSocket());
    const mount = mounts.find(fields => fields[4] === path);
    assert.ok(mount && mount[5].split(",").includes("ro"), "broker mount must be read-only");
    const request = http.get({socketPath: path, path: "/"}, response => {
      response.resume();
      assert.equal(response.statusCode, 405);
    });
    request.setTimeout(5000, () => request.destroy(new Error("socket timeout")));
  }
'

# Neither broker socket bind may create a missing host directory. Test the
# actual standalone Compose service, not a re-serialized config.
for variable in AIR_PUSH_SOCKET_HOST AIR_AGENT_COMMAND_SOCKET_HOST; do
  missing="$root/commands/missing-$variable.sock"
  if out=$(env "$variable=$missing" "${broker_compose[@]}" run --rm --no-deps --entrypoint true broker-agent 2>&1); then
    echo "missing broker socket was accepted" >&2
    exit 1
  fi
  if sudo test -e "$missing"; then
    echo "missing broker socket path was created" >&2
    exit 1
  fi
  grep -Fq "$missing" <<<"$out"
  grep -qiE "bind source path does not exist|no such file or directory" <<<"$out"
done

# Exercise the actual entrypoint through both mounted sockets. Git is a
# fixture, so the test can never use a real token or contact GitHub.
"${broker_compose[@]}" run --rm --no-deps --entrypoint bash broker-agent -c '
  set -euo pipefail
  mkdir -p /tmp/bin
  cat > /tmp/bin/git <<"STUB"
#!/bin/bash
set -euo pipefail
test -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}${AIR_AGENT_TOKEN:-}${AIR_AGENT_SIGNING_KEY:-}"
test "$AIR_AGENT_CHECKOUT_TOKEN" = read-only-fixture
case "$*" in
  *read-only-fixture*) exit 91 ;;
esac
case "$1" in
  config) echo "$*" >> /tmp/git-config ;;
  clone) mkdir -p /work/repo ;;
  symbolic-ref) echo origin/main ;;
  ls-remote) exit 2 ;;
  *) exit 92 ;;
esac
STUB
  printf "%s\n" "#!/bin/sh" "exit 93" > /tmp/bin/gh
  chmod +x /tmp/bin/{git,gh}
  export PATH=/tmp/bin:$PATH
  if out=$(air-agent 42 2>&1); then exit 1; fi
  grep -q "issue branch must be provisioned" <<<"$out"
  grep -Fq "password=\$AIR_AGENT_CHECKOUT_TOKEN" /tmp/git-config
  if out=$(air-agent 43 2>&1); then exit 1; fi
  grep -q "broker socket identity unavailable or mismatched" <<<"$out"
  if out=$(AIR_PUSH_REPOSITORY_ID=43 air-agent 42 2>&1); then exit 1; fi
  grep -q "broker socket identity unavailable or mismatched" <<<"$out"
  if out=$(AIR_AGENT_TOKEN=fixture air-agent 42 2>&1); then exit 1; fi
  grep -q "broker-only mode forbids AIR_AGENT_TOKEN" <<<"$out"
  if out=$(AIR_AGENT_COMMAND_SOCKET=/run/missing.sock air-agent 42 2>&1); then exit 1; fi
  grep -q "AIR_AGENT_COMMAND_SOCKET must be a Unix socket" <<<"$out"
  if out=$(AIR_AGENT_CHECKOUT_EXPIRES_AT=1000000000 air-agent 42 2>&1); then exit 1; fi
  grep -q "checkout credential expired or invalid" <<<"$out"
'

docker stop -t 10 air-command-ci >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' air-command-ci)" = 0

# Graceful termination closes the listener. Recreate agents after restart.
docker stop -t 10 air-broker-ci >/dev/null
test "$(docker inspect --format '{{.State.ExitCode}}' air-broker-ci)" = 0
