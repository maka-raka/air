import { existsSync, writeFileSync } from "node:fs";
import { RuntimeSecretDirectory } from "../adapters/local/runtime-secret-directory.js";
import { RuntimeReadyMessage } from "../adapters/local/runtime-service-process.js";
import { RuntimeRole } from "../application/supervise-runtime.js";

export const SupervisedFlag = "--supervised";
export const ContainedFlag = "--contained";

/** Where a contained role reports readiness and finds its credentials. The
 * marker is on the role's own tmpfs; its healthcheck tests for it. */
export const ContainedPaths = {
  ready: "/tmp/air-ready",
  secrets: "/run/secrets",
} as const;
export type ContainedPaths = Readonly<{ ready: string; secrets: string }>;

const PrivateFile = 0o600;
const CreateOnly = "wx";

/** The supervised marker is accepted only with a parent IPC channel. No
 * environment file discovery or secret exchange happens through IPC. A
 * contained role (ADR-0018) is stopped by SIGTERM and reports readiness
 * through its marker; its credentials come from the secrets directory. */
export class RuntimeWorkerChannel {
  readonly args: readonly string[];
  readonly supervised: boolean;
  readonly contained: boolean;
  readonly signal: AbortSignal;
  readonly repositoryId?: number;
  private readonly controller = new AbortController();
  private announced = false;

  constructor(
    role: RuntimeRole,
    args: readonly string[],
    private readonly paths: ContainedPaths = ContainedPaths,
  ) {
    this.supervised = args[0] === SupervisedFlag;
    this.contained = args[0] === ContainedFlag;
    if (this.supervised && !process.send)
      throw new Error("Supervised service requires a parent IPC channel");
    if (this.contained && existsSync(paths.ready))
      throw new Error("Contained service found a stale readiness marker");
    this.repositoryId = this.managed ? this.readRepositoryId() : undefined;
    if (this.managed) process.umask(0o077);
    this.args = this.managed ? args.slice(1) : args;
    this.signal = this.controller.signal;
    const stop = () => this.controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    // Stop intake on loss of supervisor; keep brokers serving existing agents.
    const intake = role === RuntimeRole.Poller || role === RuntimeRole.Queue;
    if (this.supervised && intake) process.once("disconnect", stop);
  }

  /** Started by the managed runtime, as a host process or a container. */
  get managed(): boolean {
    return this.supervised || this.contained;
  }

  /** The role's configuration source. A secret must not also be set in the
   * environment, so no credential has two competing values. */
  async environment(): Promise<NodeJS.ProcessEnv> {
    if (!this.contained) return process.env;
    const secrets = await new RuntimeSecretDirectory(this.paths.secrets).read();
    if (Object.keys(secrets).some((name) => process.env[name] !== undefined))
      throw new Error("Secret is also set in the environment");
    return { ...process.env, ...secrets };
  }

  private readRepositoryId(): number {
    const value = process.env.AIR_MANAGED_REPOSITORY_ID ?? "";
    const id = Number(value);
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(id))
      throw new Error("Supervised service requires verified repository ID");
    return id;
  }

  async run(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } finally {
      if (this.supervised && process.connected) process.disconnect?.();
    }
  }

  ready(): void {
    if (!this.managed || this.announced) return;
    if (this.signal.aborted) return;
    if (this.contained) return this.markReady();
    if (!process.connected) return;
    this.announced = true;
    process.send?.(RuntimeReadyMessage, () => undefined);
  }

  // A marker that can't be written leaves the role unhealthy; stop instead
  // of serving without a readiness signal.
  private markReady(): void {
    this.announced = true;
    try {
      writeFileSync(this.paths.ready, "", {
        flag: CreateOnly,
        mode: PrivateFile,
      });
    } catch {
      this.controller.abort();
    }
  }
}
