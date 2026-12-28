import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeLock } from "../application/setup-runtime.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import type { RuntimeInventoryPort } from "../application/run-managed-runtime.js";
import { ContainerRuntimeServices } from "../adapters/local/container-runtime-services.js";
import { DockerEngineSocketProbe } from "../adapters/local/docker-engine-socket-probe.js";
import {
  RuntimeComposePlan,
  type RuntimeRoleVars,
} from "../adapters/local/runtime-compose-plan.js";
import { RuntimeSecretStage } from "../adapters/local/runtime-secret-stage.js";
import { FileRuntimeOwnership } from "../adapters/local/file-runtime-ownership.js";
import type { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";

type Snapshot = Awaited<ReturnType<RuntimeRoleEnvironments["snapshot"]>>;
type Host = Readonly<{
  /** The host client's daemon socket. */
  dockerSocket: string;
  path: string;
  home: string;
}>;
type ProbeGroup = () => Promise<number>;

/** The engine's own socket, as the engine sees it. Docker Desktop maps this
 * path to its VM's engine; a native engine listens there. */
export const EngineSocket = "/var/run/docker.sock";
const PlanFile = "compose.json";
const PrivateFile = 0o600;
const CreateOnly = "wx";

export type PreparedProject = Readonly<{
  lifecycle: ContainerRuntimeServices;
  /** Removes the staged secrets and the plan; safe to call again. */
  remove(): Promise<void>;
}>;

/** Prepares the pilot's contained project after admission (ADR-0018): the
 * engine socket's group for the queue, the roles' secrets staged in the
 * private ownership directory and the rendered roles plan beside them. */
export class ContainedRuntimeProject {
  constructor(
    private readonly lock: RuntimeLock,
    private readonly snapshot: Snapshot,
    private readonly host: Host,
    private readonly probeGroup: ProbeGroup = () =>
      new DockerEngineSocketProbe({
        dockerSocket: host.dockerSocket,
        engineSocket: EngineSocket,
        image: lock.release.runtime,
        path: host.path,
        home: host.home,
      }).group(),
    private readonly plan = new RuntimeComposePlan(),
  ) {}

  async prepare(
    directory: string,
    inventory: Pick<RuntimeInventoryPort, "waitForDrain">,
  ): Promise<PreparedProject> {
    const engineSocketGroup = await this.probeGroup();
    const roles = this.roles();
    const staged = await new RuntimeSecretStage(directory).stage(roles);
    try {
      const planFile = join(staged.directory, PlanFile);
      const rendered = this.plan.render(this.lock, roles, {
        repositoryId: this.snapshot.settings.repositoryId,
        secretsDirectory: staged.directory,
        engineSocket: EngineSocket,
        engineSocketGroup,
      });
      await writeFile(planFile, rendered, {
        flag: CreateOnly,
        mode: PrivateFile,
      });
      const lifecycle = new ContainerRuntimeServices(
        {
          project: this.lock.project.name,
          planFile,
          dockerSocket: this.host.dockerSocket,
          path: this.host.path,
          home: this.host.home,
        },
        inventory,
      );
      return { lifecycle, remove: staged.remove };
    } catch {
      await staged.remove();
      throw new Error("Contained runtime project could not be prepared");
    }
  }

  private roles(): RuntimeRoleVars {
    const env = (role: RuntimeRole) => this.snapshot.environment(role);
    return {
      [RuntimeRole.Push]: env(RuntimeRole.Push),
      [RuntimeRole.Command]: env(RuntimeRole.Command),
      [RuntimeRole.Ui]: env(RuntimeRole.Ui),
      [RuntimeRole.Poller]: env(RuntimeRole.Poller),
      [RuntimeRole.Queue]: env(RuntimeRole.Queue),
    };
  }
}

/** Preflight, starts nothing: no staged secrets remain from a run that did
 * not stop cleanly. They hold credentials; the operator removes them. */
export function requireNoStagedSecrets(
  home: string,
  repositoryId: number,
): Promise<void> {
  const ownership = new FileRuntimeOwnership(home, repositoryId);
  return new RuntimeSecretStage(
    ownership.stagingDirectory(),
  ).requireNoneStaged();
}

/** Preflight, starts nothing beyond a throwaway probe container: the queue
 * will reach the engine's socket from the verified runtime image. */
export async function requireEngineSocket(
  lock: RuntimeLock,
  host: Host,
): Promise<void> {
  await new DockerEngineSocketProbe({
    dockerSocket: host.dockerSocket,
    engineSocket: EngineSocket,
    image: lock.release.runtime,
    path: host.path,
    home: host.home,
  }).group();
}
