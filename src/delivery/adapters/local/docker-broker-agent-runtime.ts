import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import { promisify } from "node:util";

export type BrokerAgentDockerOptions = Readonly<{
  composeFile: string;
  dockerSocket: string;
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

type SocketVerifier = (path: string) => Promise<void>;

const run = promisify(execFile);
const PrivateSocket = 0o600;
const PermissionMask = 0o777;
const MinValidityMs = 30_000;
const MaxValidityMs = 3_660_000;

const runDocker: Runner = async (args, env) => {
  await run("docker", [...args], { env, maxBuffer: 1024 * 1024 });
};

async function requireSocket(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isSocket() || info.uid !== process.getuid?.())
    throw new Error("Broker socket must be owned");
  if ((info.mode & PermissionMask) !== PrivateSocket)
    throw new Error("Broker socket must be private");
  if ((await realpath(path)) !== path)
    throw new Error("Broker socket must be canonical");
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(5000, () => socket.destroy(new Error("Socket timeout")));
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  });
}

/** Explicit standalone service; never inherit the trusted environment. */
export class DockerBrokerAgentRuntime {
  constructor(
    private readonly options: BrokerAgentDockerOptions,
    private readonly runner: Runner = runDocker,
    private readonly verifySocket: SocketVerifier = requireSocket,
    private readonly now: () => number = Date.now,
  ) {}

  async verifyTransport(): Promise<void> {
    const { pushSocket, commandSocket } = this.options;
    if (pushSocket === commandSocket)
      throw new Error("Distinct sockets required");
    await this.verifySocket(pushSocket);
    await this.verifySocket(commandSocket);
  }

  async start(issue: number, checkout: Checkout): Promise<void> {
    if (!Number.isSafeInteger(issue) || issue <= 0)
      throw new Error("Invalid issue");
    if (checkout.repositoryId !== this.options.repositoryId)
      throw new Error("Checkout repository mismatch");
    const remaining = checkout.expiresAt - this.now();
    if (!Number.isFinite(remaining) || remaining <= MinValidityMs)
      throw new Error("Checkout credential expires too soon");
    if (remaining > MaxValidityMs || !checkout.token.trim())
      throw new Error("Invalid checkout credential");
    await this.verifyTransport();
    const args = [
      "--host",
      `unix://${this.options.dockerSocket}`,
      "compose",
      "--env-file",
      "/dev/null",
      "--file",
      this.options.composeFile,
      "--project-name",
      "air-broker-only",
      "run",
      "--detach",
      "--no-deps",
      "broker-agent",
      String(issue),
    ];
    try {
      await this.runner(args, this.environment(checkout));
    } catch {
      // Child output and error objects might contain the credential.
      throw new Error("Broker-only Docker launch failed");
    }
  }

  private environment(checkout: Checkout): NodeJS.ProcessEnv {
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
      AIR_AGENT_COMMAND_SOCKET_HOST: options.commandSocket,
      ANTHROPIC_API_KEY: options.anthropicApiKey,
      CLAUDE_CODE_OAUTH_TOKEN: options.claudeOAuthToken,
    };
  }
}
