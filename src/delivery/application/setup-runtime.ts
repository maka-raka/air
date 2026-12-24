import type {
  RuntimeRelease,
  VerifyRuntimeRelease,
} from "./verify-runtime-release.js";

export type RuntimeProject = Readonly<{
  name: string;
  repository: string;
}>;

export type RuntimeLock = Readonly<{
  schemaVersion: 1;
  project: RuntimeProject;
  release: RuntimeRelease;
}>;

export const SetupResult = {
  Created: "created",
  Unchanged: "unchanged",
} as const;
export type SetupResult = (typeof SetupResult)[keyof typeof SetupResult];

export interface RuntimeProjectStore {
  identify(): Promise<RuntimeProject>;
  save(lock: RuntimeLock): Promise<SetupResult>;
}

/** Records a release candidate, never a persisted authorization to start it. */
export class SetupRuntime {
  constructor(
    private readonly verifier: Pick<VerifyRuntimeRelease, "run">,
    private readonly projects: RuntimeProjectStore,
  ) {}

  async run(
    path: string,
    version: string,
    commit: string,
  ): Promise<SetupResult> {
    return (await this.prepare(path, version, commit)).result;
  }

  async prepare(
    path: string,
    version: string,
    commit: string,
  ): Promise<Readonly<{ result: SetupResult; lock: RuntimeLock }>> {
    const project = await this.projects.identify();
    const release = await this.verifier.run(path, version, commit);
    const lock: RuntimeLock = { schemaVersion: 1, project, release };
    return { result: await this.projects.save(lock), lock };
  }
}
