import type { RuntimeLock } from "../../application/setup-runtime.js";

const ProjectName = /^air-[0-9a-f]{24}$/;
const AgentImage = /^ghcr\.io\/maka-raka\/air-agent@sha256:[0-9a-f]{64}$/;
const Repository = /^[a-z0-9-]+\/[a-z0-9][a-z0-9_.-]*$/;

/** Only the broker-only service; never merge with legacy Compose or run directly. */
export class BrokerComposePlan {
  render(lock: RuntimeLock): string {
    if (
      !ProjectName.test(lock.project.name) ||
      !Repository.test(lock.project.repository)
    )
      throw new Error("Invalid runtime project identity");
    if (!AgentImage.test(lock.release.agent))
      throw new Error("Expected immutable agent image");
    return JSON.stringify(
      {
        name: lock.project.name,
        services: {
          "broker-agent": {
            image: lock.release.agent,
            pull_policy: "never",
            profiles: ["broker-only"],
            cap_drop: ["ALL"],
            security_opt: ["no-new-privileges:true"],
            init: true,
            pids_limit: 512,
            mem_limit: "8g",
            cpus: 4,
            networks: ["egress"],
            dns: ["127.0.0.1"],
            environment: {
              HTTPS_PROXY:
                "${AIR_BROKER_EGRESS_PROXY:?set trusted egress proxy}",
              HTTP_PROXY:
                "${AIR_BROKER_EGRESS_PROXY:?set trusted egress proxy}",
              https_proxy:
                "${AIR_BROKER_EGRESS_PROXY:?set trusted egress proxy}",
              http_proxy:
                "${AIR_BROKER_EGRESS_PROXY:?set trusted egress proxy}",
              AIR_AGENT_AUTH_MODE: "broker-only",
              AIR_AGENT_MODE: "headless",
              AIR_REPOSITORY: lock.project.repository,
              AIR_AGENT_LOGIN: "${AIR_AGENT_LOGIN:?set agent login}",
              AIR_AGENT_CHECKOUT_TOKEN:
                "${AIR_AGENT_CHECKOUT_TOKEN:?set verified checkout token}",
              AIR_AGENT_CHECKOUT_EXPIRES_AT:
                "${AIR_AGENT_CHECKOUT_EXPIRES_AT:?set token expiry}",
              AIR_PUSH_REPOSITORY_ID:
                "${AIR_PUSH_REPOSITORY_ID:?set repository ID}",
              AIR_PUSH_SOCKET: "/run/air-push.sock",
              AIR_AGENT_COMMAND_SOCKET: "/run/air-command.sock",
              ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY:-}",
              CLAUDE_CODE_OAUTH_TOKEN: "${CLAUDE_CODE_OAUTH_TOKEN:-}",
            },
            volumes: [
              {
                type: "bind",
                source: "${AIR_PUSH_SOCKET_HOST:?set push socket path}",
                target: "/run/air-push.sock",
                read_only: true,
                bind: { create_host_path: false },
              },
              {
                type: "bind",
                source:
                  "${AIR_AGENT_COMMAND_SOCKET_HOST:?set command socket path}",
                target: "/run/air-command.sock",
                read_only: true,
                bind: { create_host_path: false },
              },
            ],
          },
        },
        networks: {
          egress: {
            external: true,
            name: "${AIR_BROKER_EGRESS_NETWORK:?set internal egress network}",
          },
        },
      },
      null,
      2,
    );
  }
}
