import type { RuntimeLock, RuntimeProject } from "./setup-runtime.js";
import type { VerifyRuntimeRelease } from "./verify-runtime-release.js";

export interface RuntimePlanStore {
  identify(): Promise<RuntimeProject>;
  requireMatching(lock: RuntimeLock): Promise<void>;
}

/** A preview always revalidates the release and matches the existing lock. */
export class PlanRuntime {
  constructor(
    private readonly verifier: Pick<VerifyRuntimeRelease, "run">,
    private readonly projects: RuntimePlanStore,
  ) {}

  async run(
    path: string,
    version: string,
    commit: string,
  ): Promise<RuntimeLock> {
    const project = await this.projects.identify();
    const release = await this.verifier.run(path, version, commit);
    const lock = { schemaVersion: 1 as const, project, release };
    await this.projects.requireMatching(lock);
    return lock;
  }
}
