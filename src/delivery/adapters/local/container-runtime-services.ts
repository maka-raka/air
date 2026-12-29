import { isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RuntimeInventoryPort } from "../../application/run-managed-runtime.js";
import type {
  RuntimeLifecyclePort,
  RuntimeRole,
  RuntimeService,
} from "../../application/supervise-runtime.js";
import { runInOwnGroup } from "./own-group-command.js";

const CommandTimeoutMs = 120_000;
const ReadyTimeoutMs = 120_000;
const StopTimeoutMs = 120_000;
const PollMs = 1_000;
const ProjectName = /^air-[0-9a-f]{24}$/;
const ContainerId = /^[a-f0-9]{64}$/;
const CleanExit = "0";
const Terminate = "SIGTERM";
const VolumeInit = "volume-init";
const Status = {
  Healthy: "running healthy",
  Starting: "running starting",
  Created: "created",
} as const;
const Pending: ReadonlySet<string> = new Set([Status.Starting, Status.Created]);
const ReadinessUnconfirmed = "Managed service readiness unconfirmed";
const StopUnconfirmed = "Managed service stop unconfirmed";
const InspectFormat =
  "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}";

/** Runs one Docker CLI command; resolves with its standard output. */
export type DockerCommand = (args: readonly string[]) => Promise<string>;

type Settings = Readonly<{
  project: string;
  /** The rendered roles plan (RuntimeComposePlan.render), owner-only. */
  planFile: string;
  /** The host client's daemon socket. */
  dockerSocket: string;
  path: string;
  home: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
  pollMs?: number;
}>;
type Timing = Readonly<{ readyMs: number; stopMs: number; pollMs: number }>;

// Docker CLI children run in their own process group (runInOwnGroup), so
// Ctrl+C in the operator's terminal reaches only the supervisor.
function hostDocker(settings: Settings): DockerCommand {
  return (args) =>
    runInOwnGroup(
      "docker",
      ["--host", `unix://${settings.dockerSocket}`, ...args],
      {
        env: { PATH: settings.path, HOME: settings.home },
        timeoutMs: CommandTimeoutMs,
        maxBytes: 1024 * 1024,
      },
    );
}

// `docker wait` blocks until the container stops, so it has no timeout.
function hostWait(settings: Settings): DockerCommand {
  return (args) =>
    runInOwnGroup(
      "docker",
      ["--host", `unix://${settings.dockerSocket}`, ...args],
      {
        env: { PATH: settings.path, HOME: settings.home },
        maxBytes: 1024 * 1024,
      },
    );
}

/** The trusted roles as containers of one Compose project (ADR-0018 §5).
 * volume-init runs once, before the first role. No restart, no fallback,
 * never a kill: a stop is SIGTERM and a confirmed exit 0. */
export class ContainerRuntimeServices implements RuntimeLifecyclePort {
  private initialized?: Promise<void>;
  private readonly timing: Timing;

  constructor(
    private readonly settings: Settings,
    private readonly inventory: Pick<RuntimeInventoryPort, "waitForDrain">,
    private readonly docker: DockerCommand = hostDocker(settings),
    private readonly waiter: DockerCommand = hostWait(settings),
  ) {
    if (!ProjectName.test(settings.project))
      throw new Error("Invalid runtime project name");
    for (const path of [settings.planFile, settings.dockerSocket])
      if (!isAbsolute(path) || resolve(path) !== path)
        throw new Error("Expected absolute normalized runtime path");
    this.timing = {
      readyMs: settings.readyTimeoutMs ?? ReadyTimeoutMs,
      stopMs: settings.stopTimeoutMs ?? StopTimeoutMs,
      pollMs: settings.pollMs ?? PollMs,
    };
  }

  start(role: RuntimeRole): RuntimeService {
    this.initialized ??= this.initialize();
    // A role is never created when volume-init failed.
    return new ContainerRoleService(
      this.initialized.then(
        () => this.up(role),
        () => undefined,
      ),
      this.docker,
      this.waiter,
      this.timing,
    );
  }

  waitForDrain(): Promise<void> {
    return this.inventory.waitForDrain();
  }

  private compose(args: readonly string[]): Promise<string> {
    return this.docker([
      "compose",
      "--env-file",
      "/dev/null",
      "--project-name",
      this.settings.project,
      "--file",
      this.settings.planFile,
      ...args,
    ]);
  }

  // Starts the service; the container is tracked even if `up` itself failed
  // after creating it. Undefined means none exists. Always a new container:
  // Compose would otherwise restart the previous run's, whose secret files
  // were staged by that run and are gone.
  private async up(service: string): Promise<string | undefined> {
    const started = await this.compose([
      "up",
      "--detach",
      "--force-recreate",
      "--no-deps",
      "--no-build",
      "--pull",
      "never",
      service,
    ]).then(
      () => true,
      () => false,
    );
    const ids = (await this.compose(["ps", "--all", "--quiet", service]))
      .split("\n")
      .filter(Boolean);
    if (ids.length > 1 || !ids.every((id) => ContainerId.test(id)))
      throw new Error("Ambiguous managed service container");
    if (!started && ids.length === 0) return undefined;
    return ids[0];
  }

  private async initialize(): Promise<void> {
    try {
      const id = await this.up(VolumeInit);
      if (!id) throw new Error();
      if ((await this.waiter(["wait", id])).trim() !== CleanExit)
        throw new Error();
    } catch {
      throw new Error("Managed volume initialization failed");
    }
  }
}

/** One role's container: readiness is its healthcheck, termination is
 * `docker wait`, a stop is SIGTERM and a confirmed exit 0. */
class ContainerRoleService implements RuntimeService {
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  private terminated = false;
  private stopRequested = false;
  private cleanExit = false;
  private stopping?: Promise<void>;

  constructor(
    private readonly container: Promise<string | undefined>,
    private readonly docker: DockerCommand,
    private readonly waiter: DockerCommand,
    private readonly timing: Timing,
  ) {
    this.exited = this.watch();
    this.ready = this.awaitReady();
    // A failure is observed through `ready`; never leave it unhandled here.
    this.container.catch(() => undefined);
  }

  private async watch(): Promise<void> {
    let code: string | undefined;
    try {
      const id = await this.container;
      // Nothing was created: nothing to stop, nothing in flight.
      if (!id) return this.finish(true);
      code = (await this.waiter(["wait", id])).trim();
    } catch {
      return this.finish(false);
    }
    this.finish(this.stopRequested && code === CleanExit);
  }

  private finish(clean: boolean): void {
    this.cleanExit = clean;
    this.terminated = true;
  }

  private async awaitReady(): Promise<void> {
    const deadline = performance.now() + this.timing.readyMs;
    const id = await this.container.catch(() => undefined);
    if (!id) throw new Error(ReadinessUnconfirmed);
    while (performance.now() < deadline && !this.terminated) {
      const status = await this.status(id);
      if (status === Status.Healthy) return;
      if (!Pending.has(status)) break;
      await sleep(this.timing.pollMs);
    }
    throw new Error(ReadinessUnconfirmed);
  }

  private async status(id: string): Promise<string> {
    try {
      return (
        await this.docker(["inspect", "--format", InspectFormat, id])
      ).trim();
    } catch {
      return "";
    }
  }

  stop(): Promise<void> {
    this.stopping ??= this.gracefulStop();
    return this.stopping;
  }

  private requireCleanExit(): void {
    if (!this.cleanExit) throw new Error(StopUnconfirmed);
  }

  private async gracefulStop(): Promise<void> {
    if (this.terminated) return this.requireCleanExit();
    const id = await this.container.catch(() => undefined);
    if (!id) {
      await this.exited;
      return this.requireCleanExit();
    }
    this.stopRequested = true;
    try {
      await this.docker(["kill", "--signal", Terminate, id]);
    } catch {
      throw new Error(StopUnconfirmed);
    }
    const timer = new AbortController();
    try {
      await Promise.race([
        this.exited,
        sleep(this.timing.stopMs, undefined, { signal: timer.signal }).then(
          () => {
            throw new Error(StopUnconfirmed);
          },
        ),
      ]);
    } finally {
      timer.abort();
    }
    this.requireCleanExit();
  }
}
