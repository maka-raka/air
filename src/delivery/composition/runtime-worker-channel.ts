import { existsSync, writeFileSync } from "node:fs";
import {
  ContainedFlag,
  ContainedPaths,
} from "../adapters/local/runtime-contained.js";
import { RuntimeSecretDirectory } from "../adapters/local/runtime-secret-directory.js";
import { RuntimeRole } from "../application/supervise-runtime.js";

export { ContainedFlag, ContainedPaths };

const PrivateFile = 0o600;
const CreateOnly = "wx";

/** A contained role (ADR-0018) is stopped by SIGTERM and reports readiness
 * through its marker; its credentials come from the secrets directory.
 * Without the flag a role runs standalone, configured by its environment. */
export class RuntimeWorkerChannel {
  readonly args: readonly string[];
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
    this.contained = args[0] === ContainedFlag;
    if (this.contained && existsSync(paths.ready))
      throw new Error("Contained service found a stale readiness marker");
    this.repositoryId = this.managed ? this.readRepositoryId() : undefined;
    if (this.managed) process.umask(0o077);
    this.args = this.managed ? args.slice(1) : args;
    this.signal = this.controller.signal;
    const stop = () => this.controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }

  /** Started by the managed runtime as a contained role. */
  get managed(): boolean {
    return this.contained;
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
      throw new Error("Contained service requires verified repository ID");
    return id;
  }

  async run(work: () => Promise<void>): Promise<void> {
    await work();
  }

  ready(): void {
    if (!this.contained || this.announced) return;
    if (this.signal.aborted) return;
    this.markReady();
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
