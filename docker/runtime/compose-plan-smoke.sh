#!/usr/bin/env bash
# ADR-0018 (#231): the managed project plan is valid on this Docker Compose.
# Rendered inside the built runtime image from synthetic role values; no
# container is started and no credential leaves the fixture.
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "Usage: $0 <local-runtime-image>" >&2
  exit 2
fi
image=$1
work="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/air-plan.XXXXXXXX")" && pwd -P)"
trap 'rm -rf "$work"' EXIT
docker compose version --short

render() {
  docker run --rm --network none -e AIR_PLAN_KIND="$1" -e AIR_PLAN_SECRETS="$work/secrets" \
    --entrypoint node "$image" --input-type=module -e '
    import { RuntimeComposePlan } from "/opt/air/dist/src/delivery/adapters/local/runtime-compose-plan.js";
    const project = "air-" + "a".repeat(24);
    const lock = { schemaVersion: 1, project: { name: project, repository: "fixture/project" },
      release: { release: "v0.0.0", commit: "a".repeat(40),
        runtime: "ghcr.io/maka-raka/air@sha256:" + "c".repeat(64),
        agent: "ghcr.io/maka-raka/air-agent@sha256:" + "b".repeat(64) } };
    const base = { AIR_REPOSITORY: "fixture/project", AIR_MODE: "lite" };
    const roles = {
      push: { ...base, AIR_PUSH_READ_TOKEN: "fixture", AIR_GITHUB_APP_PRIVATE_KEY_PEM: "fixture" },
      command: { ...base, AIR_AGENT_TOKEN: "fixture", AIR_AGENT_SIGNING_KEY: "fixture" },
      ui: { ...base, AIR_UI_TOKEN: "fixture", AIR_UI_HOST: "127.0.0.1" },
      poller: { ...base, AIR_GITHUB_TOKEN: "fixture", AIR_OPERATOR_SIGNING_KEY: "fixture",
        AIR_AGENT_MODELS: "{\"build\":\"$literal\"}" },
      queue: { ...base, AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "fixture", ANTHROPIC_API_KEY: "fixture" },
    };
    const host = { repositoryId: 42, secretsDirectory: process.env.AIR_PLAN_SECRETS,
      engineSocket: "/var/run/docker.sock", engineSocketGroup: 0 };
    const plan = new RuntimeComposePlan();
    console.log(process.env.AIR_PLAN_KIND === "agent" ? plan.renderAgent(lock) : plan.render(lock, roles, host));
  '
}

for role in push command ui poller queue; do mkdir -p "$work/secrets/$role"; done
for file in push/AIR_PUSH_READ_TOKEN push/AIR_GITHUB_APP_PRIVATE_KEY_PEM command/AIR_AGENT_TOKEN \
  command/AIR_AGENT_SIGNING_KEY ui/AIR_UI_TOKEN poller/AIR_GITHUB_TOKEN \
  poller/AIR_OPERATOR_SIGNING_KEY queue/AIR_CHECKOUT_APP_PRIVATE_KEY_PEM queue/ANTHROPIC_API_KEY; do
  printf fixture >"$work/secrets/$file"
done
render roles >"$work/roles.json"
render agent >"$work/agent.json"

# The roles plan needs nothing from the shell: an empty environment file.
# `config` re-escapes literal dollars, so an uninterpolated value shows as `$$`.
roles=$(env -i PATH="$PATH" HOME="$HOME" docker compose --env-file /dev/null -f "$work/roles.json" config --format json)
jq -e '
  (.services | keys) == ["command","poller","push","queue","ui","volume-init"] and
  ([.services | to_entries[] | select(.key != "volume-init") | .value.entrypoint[-1]] | unique) == ["--contained"] and
  .services.poller.environment.AIR_AGENT_MODELS == "{\"build\":\"$$literal\"}" and
  .services.ui.ports[0].host_ip == "127.0.0.1" and
  ([.services | to_entries[] | select(.value.group_add != null) | .key]) == ["queue"] and
  ([.services.push.secrets[].target] | sort) == ["AIR_GITHUB_APP_PRIVATE_KEY_PEM","AIR_PUSH_READ_TOKEN"] and
  (.volumes | keys | length) == 11
' <<<"$roles" >/dev/null
echo "PASS: roles plan resolves on this Compose"

# The agent plan resolves only with the queue's per-launch variables.
if docker compose --env-file /dev/null -f "$work/agent.json" --profile broker-only config >/dev/null 2>&1; then
  echo "agent plan resolved without launch variables" >&2
  exit 1
fi
agent=$(AIR_AGENT_ISSUE=42 AIR_AGENT_LOGIN=agent AIR_AGENT_CHECKOUT_TOKEN=fixture \
  AIR_AGENT_CHECKOUT_EXPIRES_AT=1 AIR_PUSH_REPOSITORY_ID=42 AIR_BROKER_EGRESS_NETWORK=egress \
  AIR_BROKER_EGRESS_PROXY=http://172.30.42.2:3128 \
  docker compose --env-file /dev/null -f "$work/agent.json" --profile broker-only config --format json)
jq -e '
  .services["broker-agent"].volumes == [
    {type:"volume",source:"push-socket",target:"/run/air-push.sock",read_only:true,volume:{subpath:"push.sock"}},
    {type:"volume",source:"command-sockets",target:"/run/air-command.sock",read_only:true,volume:{subpath:"issue-42/commands.sock"}}
  ] and
  .volumes["push-socket"].external == true and
  .volumes["push-socket"].name == "air-aaaaaaaaaaaaaaaaaaaaaaaa_push-socket"
' <<<"$agent" >/dev/null
echo "PASS: agent plan mounts only its issue socket from external volumes"
