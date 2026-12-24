import type { RuntimeLock } from "./setup-runtime.js";

export type RuntimeHostSettings = Readonly<{
  repository: string;
  repositoryId: number;
  dockerSocket: string;
  egressNetwork: string;
  egressProxy: string;
}>;

export class CheckRuntimeStart {
  constructor(
    private readonly plan: (
      path: string,
      commit: string,
    ) => Promise<RuntimeLock>,
    private readonly roles: (
      directory: string,
      repository: string,
    ) => Promise<RuntimeHostSettings>,
    private readonly host: (
      lock: RuntimeLock,
      settings: RuntimeHostSettings,
    ) => Promise<void>,
  ) {}

  async run(path: string, commit: string, directory: string): Promise<void> {
    const lock = await this.plan(path, commit);
    const settings = await this.roles(directory, lock.project.repository);
    await this.host(lock, settings);
  }
}
