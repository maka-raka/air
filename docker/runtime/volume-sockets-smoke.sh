#!/usr/bin/env bash
# ADR-0018 spike (#231), credential-free: brokers in containers with sockets
# on named volumes; agents reach only their own issue's socket. Synthetic
# keys, --network none everywhere, no GitHub or registry access.
set -euo pipefail

if [[ $# != 2 ]]; then
  echo "Usage: $0 <local-runtime-image> <local-agent-image>" >&2
  exit 2
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export AIR_RUNTIME_IMAGE=$1 AIR_AGENT_IMAGE=$2
docker image inspect "$AIR_RUNTIME_IMAGE" "$AIR_AGENT_IMAGE" >/dev/null

printf 'AIR volume-socket spike (credential-free)\n'
printf 'client_platform=%s\n' "$(uname -s)"
docker version --format 'engine={{.Server.Version}} os={{.Server.Os}} arch={{.Server.Arch}}'
docker compose version --short

secrets="$(mktemp -d "${TMPDIR:-/tmp}/air-spike.XXXXXXXX")"
project="air-spike-$(basename "$secrets" | tr -dc 'a-zA-Z0-9' | tr 'A-Z' 'a-z')"
export AIR_SPIKE_SECRETS=$secrets AIR_SPIKE_ISSUE=42
compose=(docker compose --env-file /dev/null -p "$project" -f "$here/volume-sockets.compose.yaml")
cleanup() {
  code=$?
  trap - EXIT
  # Synthetic inputs only, so broker output is safe to show.
  if [[ "$code" != 0 ]]; then "${compose[@]}" logs --no-color push command >&2 || true; fi
  "${compose[@]}" --profile agent down --volumes --timeout 10 >/dev/null 2>&1 || code=1
  rm -rf "$secrets"
  if [[ "$code" != 0 ]]; then echo "FAIL: volume-socket spike" >&2; else echo "PASS: volume-socket spike and cleanup"; fi
  exit "$code"
}
trap cleanup EXIT

umask 077
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$secrets/push_app_key" 2>/dev/null
printf 'fixture-read-token' >"$secrets/push_read_token"
# Outside Swarm a Compose secret is a bind mount that keeps the host owner,
# so the runtime user can only read it through the other bits. The private
# 0700 host directory is the boundary; only this role mounts the file.
chmod 0644 "$secrets"/push_*
AIR_SPIKE_OPERATOR_PUBLIC_KEY="$(openssl genpkey -algorithm ED25519 | openssl pkey -pubout -outform DER | base64 | tr -d '\n')"
export AIR_SPIKE_OPERATOR_PUBLIC_KEY
AIR_SPIKE_APPROVER_PUBLIC_KEY="$(openssl genpkey -algorithm ED25519 | openssl pkey -pubout -outform DER | base64 | tr -d '\n')"
export AIR_SPIKE_APPROVER_PUBLIC_KEY

"${compose[@]}" up --detach --wait --wait-timeout 60 push command >/dev/null
echo "PASS: brokers healthy on volume sockets"

# Secrets: read-only files in the push broker only, never in its environment.
"${compose[@]}" exec -T push node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));
  for (const name of ["AIR_PUSH_READ_TOKEN", "AIR_GITHUB_APP_PRIVATE_KEY_PEM"]) {
    const path = "/run/secrets/" + name;
    const st = fs.statSync(path);
    console.log(`secret ${name}: uid=${st.uid} mode=${(st.mode & 0o777).toString(8)}`);
    fs.accessSync(path, fs.constants.R_OK);
    assert.throws(() => fs.accessSync(path, fs.constants.W_OK), name + " writable");
    const mount = mounts.find((f) => f[4] === path);
    assert.ok(mount && mount[5].split(",").includes("ro"), name + " must be read-only");
  }
'
# The container configuration never carries credential values.
if docker inspect --format '{{json .Config.Env}}' "$("${compose[@]}" ps -q push)" |
  grep -qE 'AIR_PUSH_READ_TOKEN|AIR_GITHUB_APP_PRIVATE_KEY_PEM|fixture-read-token'; then
  echo "credential in container configuration" >&2
  exit 1
fi
"${compose[@]}" exec -T command sh -c '! test -e /run/secrets'
echo "PASS: secrets read-only in the push broker only"

# The broker side still sees native sockets with its own owner and 0600.
for target in push:/broker/socket/push.sock command:/commands/issue-42/commands.sock; do
  "${compose[@]}" exec -T "${target%%:*}" node -e '
    const st = require("node:fs").lstatSync(process.argv[1]);
    if (!st.isSocket() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600) {
      console.error(`broker socket ${process.argv[1]}: uid=${st.uid} mode=${(st.mode & 0o777).toString(8)}`);
      process.exit(1);
    }' "${target#*:}"
done
echo "PASS: broker sockets owned by the runtime user, 0600"

agent_check='
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const http = require("node:http");
  const issue = Number(process.env.AIR_SPIKE_ISSUE);
  const mounts = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));
  const expected = {
    [process.env.AIR_PUSH_SOCKET]: { kind: "push", repositoryId: 42 },
    [process.env.AIR_AGENT_COMMAND_SOCKET]: { kind: "command", repositoryId: 42, issue },
  };
  for (const [path, identity] of Object.entries(expected)) {
    const st = fs.lstatSync(path);
    assert.ok(st.isSocket(), path + " is not a socket");
    assert.equal(st.uid, process.getuid(), path + " owner");
    assert.equal(st.mode & 0o777, 0o600, path + " mode");
    const mount = mounts.find((f) => f[4] === path);
    assert.ok(mount && mount[5].split(",").includes("ro"), path + " must be read-only");
    console.log(`agent ${issue}: ${path} uid=${st.uid} mode=600 ro mount-root=${mount[3]}`);
  }
  // Nothing else from the broker volumes is visible.
  for (const path of ["/broker", "/commands", "/run/secrets"]) assert.ok(!fs.existsSync(path), path);
  const other = issue === 42 ? 43 : 42;
  assert.ok(!mounts.some((f) => f[3].includes("issue-" + other)), "other issue mounted");
  let pending = 2;
  for (const [path, identity] of Object.entries(expected)) {
    const req = http.get({ socketPath: path, path: "/v1/identity" }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        assert.equal(res.statusCode, 200);
        assert.deepEqual(JSON.parse(body), identity);
        if (--pending === 0) console.log(`agent ${issue}: both broker identities match`);
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error("socket timeout")));
  }
'
for issue in 42 43; do
  AIR_SPIKE_ISSUE=$issue "${compose[@]}" run --rm --no-deps --entrypoint node agent -e "$agent_check"
done
echo "PASS: each agent reaches only its own issue socket, as the non-root user"

# A subpath that doesn't exist yet must fail, not appear as an empty mount.
if AIR_SPIKE_ISSUE=44 "${compose[@]}" run --rm --no-deps --entrypoint true agent >/dev/null 2>&1; then
  echo "agent started without its issue socket" >&2
  exit 1
fi
echo "PASS: missing issue socket refuses the agent"

"${compose[@]}" stop --timeout 10 push command >/dev/null
for service in push command; do
  code="$(docker inspect --format '{{.State.ExitCode}}' "$("${compose[@]}" ps -a -q "$service")")"
  [[ "$code" == 0 ]] || { echo "$service exit $code" >&2; exit 1; }
done
echo "PASS: brokers stop gracefully"
