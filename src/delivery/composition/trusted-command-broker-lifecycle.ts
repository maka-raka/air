import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { validLaunchAttempt } from "../adapters/local/command-broker-control.js";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";
import { BrokerSocketIdentityClient } from "../adapters/local/broker-socket-identity-client.js";
import type { AgentCommandReply } from "../adapters/local/agent-command-protocol.js";
import type { AgentInvocation } from "./agent-cli.js";
import { TrustedAgentCommandRuntime } from "./trusted-agent-command-runtime.js";
import { TrustedAgentCommandSocketServer } from "./trusted-agent-command-socket-server.js";

const Rejected = "rejected";
const LaunchEvidence = {
  Pending: "pending",
  Confirmed: "confirmed",
  Uncertain: "uncertain",
} as const;
type LaunchEvidence = (typeof LaunchEvidence)[keyof typeof LaunchEvidence];
const PrivateDirectory = 0o700;
const PermissionMask = 0o777;

type Execute = (invocation: AgentInvocation) => Promise<AgentCommandReply>;

function validId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Lives in the trusted command service, never the Docker launcher.
 * Existing directories are not adopted or removed automatically. */
export class TrustedCommandBrokerLifecycle {
  private readonly active = new Map<number, TrustedAgentCommandSocketServer>();
  private readonly busy = new Set<number>();
  private snapshot: string | null = null;
  private sealed = false;
  private readonly evidence = new Map<
    number,
    Readonly<{ attempt: string; state: LaunchEvidence }>
  >();

  constructor(
    private readonly root: string,
    private readonly repositoryId: number,
    private readonly execute: Execute,
    private readonly maxActive = 32,
    private readonly verifyIntegrity: () => Promise<void> = async () => {},
  ) {
    if (!validId(maxActive)) throw new Error("Invalid broker capacity");
    if (!validId(repositoryId)) throw new Error("Invalid repository");
    if (!isAbsolute(root) || resolve(root) !== root)
      throw new Error("Invalid command broker root");
  }

  async start(issue: number): Promise<string> {
    await this.verifyIntegrity();
    this.requireOpen();
    this.reserve(issue);
    try {
      if (this.active.has(issue)) throw new Error("Broker already active");
      return await this.createWithinCapacity(issue);
    } finally {
      this.busy.delete(issue);
    }
  }

  async ensure(issue: number, attempt: string): Promise<string> {
    if (!validLaunchAttempt(attempt)) throw new Error("Invalid launch attempt");
    await this.verifyIntegrity();
    this.requireOpen();
    this.reserve(issue);
    try {
      const server = this.active.get(issue);
      if (!server) {
        const socket = await this.createWithinCapacity(issue);
        this.evidence.set(issue, { attempt, state: LaunchEvidence.Pending });
        return socket;
      }
      const previous = this.evidence.get(issue);
      if (previous?.attempt !== attempt) {
        this.evidence.set(issue, {
          attempt,
          state:
            previous?.state === LaunchEvidence.Confirmed
              ? LaunchEvidence.Pending
              : LaunchEvidence.Uncertain,
        });
      }
      await this.verifyRoot();
      await new BrokerSocketIdentityClient().verify(server.socketPath, {
        kind: BrokerKind.Command,
        repositoryId: this.repositoryId,
        issue,
      });
      return server.socketPath;
    } finally {
      this.busy.delete(issue);
    }
  }

  /** Only the trusted launcher may acknowledge a successful container start. */
  confirm(issue: number, attempt: string): void {
    this.requireOpen();
    this.snapshot = null;
    if (!this.active.has(issue) || this.busy.has(issue))
      throw new Error("No stable broker to confirm");
    const evidence = this.evidence.get(issue);
    if (evidence?.attempt !== attempt)
      throw new Error("Unknown launch attempt");
    if (evidence.state === LaunchEvidence.Pending)
      this.evidence.set(issue, { attempt, state: LaunchEvidence.Confirmed });
  }

  beginReconciliation(snapshot: string): void {
    this.requireOpen();
    if (!validLaunchAttempt(snapshot)) throw new Error("Invalid snapshot ID");
    if (this.busy.size > 0) throw new Error("Broker operation in progress");
    this.snapshot = snapshot;
  }

  /** Called under exclusive queue ownership with an authoritative all-run snapshot.
   * Unknown, pending and ambiguous launches are never retired automatically. */
  async reconcile(
    snapshot: string,
    retained: readonly number[],
  ): Promise<void> {
    this.requireOpen();
    if (this.snapshot !== snapshot) throw new Error("Stale retention snapshot");
    this.snapshot = null;
    if (!retained.every(validId)) throw new Error("Invalid retention snapshot");
    if (this.busy.size > 0) throw new Error("Broker operation in progress");
    const keep = new Set(retained);
    const retiring = [...this.active.keys()].filter(
      (issue) =>
        this.evidence.get(issue)?.state === LaunchEvidence.Confirmed &&
        !keep.has(issue),
    );
    const results = await Promise.allSettled(
      retiring.map((issue) => this.stop(issue)),
    );
    if (results.some((result) => result.status === Rejected))
      throw new Error("Command broker reconciliation incomplete");
  }

  /** Freeze provisioning only after every launch attempt is known. Existing
   * issue listeners remain available while the supervisor checks inventory. */
  sealForDrain(): void {
    this.sealed = true;
    if (this.busy.size !== 0 || this.snapshot !== null)
      throw new Error("Broker operation or reconciliation unconfirmed");
    const unresolved = [...this.active.keys()].some(
      (issue) => this.evidence.get(issue)?.state !== LaunchEvidence.Confirmed,
    );
    if (unresolved) throw new Error("Broker launch evidence unconfirmed");
  }

  private requireOpen(): void {
    if (this.sealed) throw new Error("Broker provisioning sealed");
  }

  /** Only after control ingress closes and the operator has quiesced agents. */
  async stopAll(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.active.keys()].map((issue) => this.stop(issue)),
    );
    if (results.some((result) => result.status === Rejected))
      throw new Error("Command broker shutdown incomplete");
  }

  private async createWithinCapacity(issue: number): Promise<string> {
    const pending = [...this.busy].filter((id) => !this.active.has(id));
    if (this.active.size + pending.length > this.maxActive)
      throw new Error("Command broker capacity exhausted");
    return this.create(issue);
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
      this.evidence.delete(issue);
    } finally {
      this.busy.delete(issue);
    }
  }

  private reserve(issue: number): void {
    if (!validId(issue)) throw new Error("Invalid issue");
    if (this.busy.has(issue)) throw new Error("Broker operation in progress");
    this.snapshot = null;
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
