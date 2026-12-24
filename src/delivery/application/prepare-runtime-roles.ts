import type { RuntimeProjectStore } from "./setup-runtime.js";

export interface RuntimeRoleScaffoldPort {
  create(directory: string, repository: string): Promise<void>;
}

/** Prepare local templates only; the project identity is a hint, not admission. */
export class PrepareRuntimeRoles {
  constructor(
    private readonly projects: Pick<RuntimeProjectStore, "identify">,
    private readonly scaffold: RuntimeRoleScaffoldPort,
  ) {}

  async run(directory: string): Promise<void> {
    const project = await this.projects.identify();
    await this.scaffold.create(directory, project.repository);
  }
}
