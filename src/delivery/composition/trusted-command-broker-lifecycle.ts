import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";
import { BrokerSocketIdentityClient } from "../adapters/local/broker-socket-identity-client.js";
import type { AgentCommandReply } from "../adapters/local/agent-command-protocol.js";
import type { AgentInvocation } from "./agent-cli.js";
import { TrustedAgentCommandRuntime } from "./trusted-agent-command-runtime.js";
import { TrustedAgentCommandSocketServer } from "./trusted-agent-command-socket-server.js";

const PrivateDirectory = 0o700;
const PermissionMask = 0o777;

type Execute = (invocation: AgentInvocation) => Promise<AgentCommandReply>;

function validId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Lives in the trusted command service, never the Docker launcher.
 * Existing directories are not adopted or removed automatically. */
export class TrustedCommandBrokerLifecycle {
  private readonly active = new Map<
    number,
    TrustedAgentCommandSocketServer
  >();
  private readonly busy = new Set<number>();

  constructor(
    private readonly root: string,
    private readonly repositoryId: number,
    private readonly execute: Execute,
  ) {
    if (!validId(repositoryId)) throw new Error("Invalid repository");
    if (!isAbsolute(root) || resolve(root) !== root)
      throw new Error("Invalid command broker root");
  }

  async start(issue: number): Promise<string> {
    this.reserve(issue);
    try {
      if (this.active.has(issue)) throw new Error("Broker already active");
      return await this.create(issue);
    } finally {
      this.busy.delete(issue);
    }
  }

  /** Caller must first establish that no agent uses this socket. */
  async stop(issue: number): Promise<void> {
    this.reserve(issue);
    try {
      const server = this.active.get(issue);
      if (!server) throw new Error("Broker not owned");
      await server.stop();
      await rmdir(this.directory(issue));
      this.active.delete(issue);
    } finally {
      this.busy.delete(issue);
    }
  }

  private reserve(issue: number): void {
    if (!validId(issue)) throw new Error("Invalid issue");
    if (this.busy.has(issue)) throw new Error("Broker operation in progress");
    this.busy.add(issue);
  }

  private directory(issue: number): string {
    return join(this.root, `issue-${issue}`);
  }

  private async create(issue: number): Promise<string> {
    await this.verifyRoot();
    const directory = this.directory(issue);
    await mkdir(directory, { mode: PrivateDirectory });
    const identity = {
      kind: BrokerKind.Command,
      repositoryId: this.repositoryId,
      issue,
    };
    const server = new TrustedAgentCommandSocketServer(
      directory,
      new TrustedAgentCommandRuntime(issue, this.execute),
      identity,
    );
    await server.start();
    try {
      await new BrokerSocketIdentityClient().verify(
        server.socketPath,
        identity,
      );
    } catch {
      await server.stop();
      throw new Error("Command broker readiness failed");
    }
    this.active.set(issue, server);
    return server.socketPath;
  }

  private async verifyRoot(): Promise<void> {
    if ((await realpath(this.root)) !== this.root)
      throw new Error("Command broker root must be canonical");
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Command broker root must be owned");
    if ((info.mode & PermissionMask) !== PrivateDirectory)
      throw new Error("Command broker root must be private");
  }
}
