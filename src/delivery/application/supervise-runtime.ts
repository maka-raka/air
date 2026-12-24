/** Trusted runtime lifecycle; concrete processes and inventory stay behind ports. */
export const RuntimeRole = {
  Push: "push",
  Command: "command",
  Ui: "ui",
  Queue: "queue",
  Poller: "poller",
} as const;
export type RuntimeRole = (typeof RuntimeRole)[keyof typeof RuntimeRole];

const Startup = [
  RuntimeRole.Push,
  RuntimeRole.Command,
  RuntimeRole.Ui,
  RuntimeRole.Queue,
  RuntimeRole.Poller,
] as const;

export interface RuntimeService {
  /** Resolves only after role-specific readiness; rejects on timeout or failure. */
  readonly ready: Promise<void>;
  /** Resolves when termination has been confirmed, including unexpected exits. */
  readonly exited: Promise<void>;
  /** Requests graceful stop and verifies clean completion. An abnormal or
   * unsolicited exit is not proof that in-flight work ended. Never force-kills. */
  stop(): Promise<void>;
}

export interface RuntimeLifecyclePort {
  /** Either returns a tracked handle or fails without starting a service. */
  start(role: RuntimeRole): RuntimeService;
  /** Resolves only on confirmed quiescence; unknown inventory is not empty. */
  waitForDrain(): Promise<void>;
}

const Interrupted = Symbol("interrupted");
const Ready = Symbol("ready");
const Rejected = "rejected";

/** No automatic restarts, cleanup or fallbacks. Only a verified drain permits
 * broker shutdown after queue dispatch may have begun. */
export class SuperviseRuntime {
  constructor(private readonly lifecycle: RuntimeLifecyclePort) {}

  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const services = new Map<RuntimeRole, RuntimeService>();
    let interrupt!: () => void;
    const interruption = new Promise<typeof Interrupted>((resolve) => {
      interrupt = () => resolve(Interrupted);
    });
    let failed = false;
    let stopping = false;
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      for (const role of Startup) {
        if (signal.aborted || failed) break;
        const service = this.lifecycle.start(role);
        services.set(role, service);
        const unexpectedExit = () => {
          if (stopping) return;
          failed = true;
          interrupt();
        };
        void service.exited.then(unexpectedExit, unexpectedExit);
        const result = await Promise.race([
          service.ready.then(() => Ready),
          interruption,
        ]);
        if (result === Interrupted) break;
      }
      await interruption;
    } catch {
      failed = true;
    } finally {
      stopping = true;
      signal.removeEventListener("abort", interrupt);
      await this.shutdown(services);
    }
    if (failed) throw new Error("Runtime service failed; no automatic restart");
  }

  private async stop(service: RuntimeService | undefined): Promise<void> {
    await service?.stop();
  }

  private async shutdown(
    services: ReadonlyMap<RuntimeRole, RuntimeService>,
  ): Promise<void> {
    // Both intake roles must be stopped even if either stop cannot be confirmed.
    const intake = await Promise.allSettled([
      this.stop(services.get(RuntimeRole.Poller)),
      this.stop(services.get(RuntimeRole.Queue)),
    ]);
    if (intake.some((result) => result.status === Rejected))
      throw new Error("Intake stop unconfirmed; brokers retained");
    try {
      if (services.has(RuntimeRole.Queue)) await this.lifecycle.waitForDrain();
    } catch {
      throw new Error("Agent drain unconfirmed; brokers retained");
    }
    const support = await Promise.allSettled([
      this.stop(services.get(RuntimeRole.Ui)),
      this.stop(services.get(RuntimeRole.Command)),
      this.stop(services.get(RuntimeRole.Push)),
    ]);
    if (support.some((result) => result.status === Rejected))
      throw new Error("Support service stop unconfirmed");
  }
}
