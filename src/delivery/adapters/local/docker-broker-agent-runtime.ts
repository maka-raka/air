import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import type { AgentLaunch } from "../../application/agent-launch.js";
import type { ExitedRun } from "../../application/recover-dead-runs.js";
import { DeliveryPhase } from "../../domain/state-machine.js";
import { BrokerKind, type BrokerIdentity } from "./broker-identity-protocol.js";
import { EgressProfile } from "./egress-connect-proxy.js";
import { requireInternalNetwork } from "./docker-egress-network.js";
import { BrokerSocketIdentityClient } from "./broker-socket-identity-client.js";
import {
  AgentContainerLabel,
  DockerAgentInventory,
} from "./docker-agent-runtime.js";

export type BrokerAgentDockerOptions = Readonly<{
  composeFile: string;
  managedProject?: string;
  dockerSocket: string;
  egressNetwork: string;
  egressProxy: string;
  pushSocket: string;
  commandSocket: string;
  repository: string;
  login: string;
  repositoryId: number;
  anthropicApiKey: string;
  claudeOAuthToken: string;
  path: string;
  home: string;
}>;

type Checkout = Readonly<{
  token: string;
  repositoryId: number;
  expiresAt: number;
}>;

type Runner = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<void>;

type SocketVerifier = (path: string, expected: BrokerIdentity) => Promise<void>;

type NetworkVerifier = (options: BrokerAgentDockerOptions) => Promise<void>;

const run = promisify(execFile);
async function requireBrokerNetwork(
  options: BrokerAgentDockerOptions,
): Promise<void> {
  await requireInternalNetwork(
    options,
    { PATH: options.path, HOME: options.home },
    EgressProfile.Agent,
    ["--host", `unix://${options.dockerSocket}`],
  );
}

const ManagedProject = /^air-[0-9a-f]{24}$/;
const PrivateSocket = 0o600;
const PermissionMask = 0o777;
const MinValidityMs = 30_000;
const MaxValidityMs = 3_660_000;
const ModelName = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const ContainerName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const Phases: ReadonlySet<string> = new Set(Object.values(DeliveryPhase));

const runDocker: Runner = async (args, env) => {
  await run("docker", [...args], { env, maxBuffer: 1024 * 1024 });
};

async function requireSocket(
  path: string,
  expected: BrokerIdentity,
): Promise<void> {
  const info = await lstat(path);
  if (!info.isSocket() || info.uid !== process.getuid?.())
    throw new Error("Broker socket must be owned");
  if ((info.mode & PermissionMask) !== PrivateSocket)
    throw new Error("Broker socket must be private");
  if ((await realpath(path)) !== path)
    throw new Error("Broker socket must be canonical");
  await new BrokerSocketIdentityClient().verify(path, expected);
}

/** Explicit standalone service; never inherit the trusted environment. */
export class DockerBrokerAgentRuntime {
  constructor(
    private readonly options: BrokerAgentDockerOptions,
    private readonly runner: Runner = runDocker,
    private readonly verifySocket: SocketVerifier = requireSocket,
    private readonly now: () => number = Date.now,
    private readonly verifyNetwork: NetworkVerifier = requireBrokerNetwork,
  ) {
    if (
      options.managedProject !== undefined &&
      !ManagedProject.test(options.managedProject)
    )
      throw new Error("Invalid managed Compose project name");
  }

  async verifyTransport(issue: number): Promise<void> {
    if (!Number.isSafeInteger(issue) || issue <= 0)
      throw new Error("Invalid issue");
    const { pushSocket, commandSocket } = this.options;
    if (pushSocket === commandSocket)
      throw new Error("Distinct sockets required");
    const repositoryId = this.options.repositoryId;
    await this.verifySocket(pushSocket, {
      kind: BrokerKind.Push,
      repositoryId,
    });
    await this.verifySocket(commandSocket, {
      kind: BrokerKind.Command,
      repositoryId,
      issue,
    });
    await this.verifyNetwork(this.options);
  }

  start(issue: number, checkout: Checkout): Promise<void> {
    return this.launch(issue, checkout, [], []);
  }

  async startRun(
    launch: AgentLaunch,
    checkout: Checkout,
    model: string | null,
  ): Promise<void> {
    if (!Phases.has(launch.phase)) throw new Error("Invalid phase");
    if (model !== null && !ModelName.test(model))
      throw new Error("Invalid model");
    const extra = [
      "--label",
      `${AgentContainerLabel.Phase}=${launch.phase}`,
      ...(model ? ["--env", `ANTHROPIC_MODEL=${model}`] : []),
    ];
    return this.launch(launch.issue, checkout, extra, []);
  }

  async finishRun(run: ExitedRun, checkout: Checkout): Promise<void> {
    if (!ContainerName.test(run.name)) throw new Error("Invalid run");
    if (run.finishes !== undefined) throw new Error("Cannot finish a finisher");
    if (run.exitCode === null || run.exitCode === 0)
      throw new Error("Run did not fail");
    return this.launch(
      run.issue,
      checkout,
      ["--label", `${AgentContainerLabel.Finishes}=${run.name}`],
      ["--finish"],
    );
  }

  private async launch(
    issue: number,
    checkout: Checkout,
    extra: readonly string[],
    command: readonly string[],
  ): Promise<void> {
    if (!Number.isSafeInteger(issue) || issue <= 0)
      throw new Error("Invalid issue");
    if (checkout.repositoryId !== this.options.repositoryId)
      throw new Error("Checkout repository mismatch");
    const remaining = checkout.expiresAt - this.now();
    if (!Number.isFinite(remaining) || remaining <= MinValidityMs)
      throw new Error("Checkout credential expires too soon");
    if (remaining > MaxValidityMs || !checkout.token.trim())
      throw new Error("Invalid checkout credential");
    await this.verifyTransport(issue);
    if (checkout.expiresAt - this.now() <= MinValidityMs)
      throw new Error("Checkout credential expires too soon");
    const args = [
      "--host",
      `unix://${this.options.dockerSocket}`,
      "compose",
      "--env-file",
      "/dev/null",
      "--file",
      this.options.composeFile,
      "--project-name",
      this.options.managedProject ?? "air-broker-only",
      "run",
      "--detach",
      "--no-deps",
      ...(this.options.managedProject ? ["--pull", "never"] : []),
      "--label",
      `${AgentContainerLabel.Issue}=${issue}`,
      "--label",
      `${AgentContainerLabel.BrokerRepository}=${this.options.repositoryId}`,
      ...extra,
      "broker-agent",
      ...command,
      String(issue),
    ];
    try {
      await this.runner(args, this.environment(issue, checkout));
    } catch {
      // Child output and error objects might contain the credential.
      throw new Error("Broker-only Docker launch failed");
    }
  }

  // AIR_AGENT_ISSUE selects the issue's command socket subpath in the
  // contained agent plan; the host-path plan ignores it.
  private environment(issue: number, checkout: Checkout): NodeJS.ProcessEnv {
    const options = this.options;
    return {
      PATH: options.path,
      HOME: options.home,
      AIR_REPOSITORY: options.repository,
      AIR_AGENT_LOGIN: options.login,
      AIR_AGENT_CHECKOUT_TOKEN: checkout.token,
      AIR_AGENT_CHECKOUT_EXPIRES_AT: String(
        Math.floor(checkout.expiresAt / 1000),
      ),
      AIR_PUSH_REPOSITORY_ID: String(options.repositoryId),
      AIR_PUSH_SOCKET_HOST: options.pushSocket,
      AIR_BROKER_EGRESS_NETWORK: options.egressNetwork,
      AIR_BROKER_EGRESS_PROXY: options.egressProxy,
      AIR_AGENT_COMMAND_SOCKET_HOST: options.commandSocket,
      AIR_AGENT_ISSUE: String(issue),
      ANTHROPIC_API_KEY: options.anthropicApiKey,
      CLAUDE_CODE_OAUTH_TOKEN: options.claudeOAuthToken,
    };
  }
}

/** Inventory never inherits the checkout App key or ambient Docker context. */
export function brokerAgentInventory(
  options: Pick<
    BrokerAgentDockerOptions,
    "dockerSocket" | "repositoryId" | "path" | "home"
  >,
): DockerAgentInventory {
  return new DockerAgentInventory(
    "docker",
    async (file, args) => {
      try {
        const result = await run(
          file,
          ["--host", `unix://${options.dockerSocket}`, ...args],
          {
            env: { PATH: options.path, HOME: options.home },
            maxBuffer: 1024 * 1024,
          },
        );
        return result.stdout;
      } catch {
        throw new Error("Broker-only Docker inventory failed");
      }
    },
    options.repositoryId,
  );
}
