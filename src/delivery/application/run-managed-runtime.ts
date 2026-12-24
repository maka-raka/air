import {
  SuperviseRuntime,
  type RuntimeLifecyclePort,
} from "./supervise-runtime.js";

export interface RuntimeOwnershipPort {
  acquire(): Promise<Readonly<{ release(): Promise<void> }>>;
}

export interface RuntimeAdmissionPort {
  /** Includes live admission; must not start services or dispatch work. */
  verify(): Promise<void>;
}

export interface RuntimeInventoryPort {
  /** Refuse retained or ambiguous state before starting. */
  requireEmpty(): Promise<void>;
  /** Wait for confirmed agent quiescence, never mutate containers. */
  waitForDrain(): Promise<void>;
}

/** Acquire before admission to avoid concurrent managed starts. Any failure
 * after supervisor entry retains ownership for explicit reconciliation. */
export class RunManagedRuntime {
  constructor(
    private readonly ownership: RuntimeOwnershipPort,
    private readonly admission: RuntimeAdmissionPort,
    private readonly inventory: RuntimeInventoryPort,
    private readonly services: Pick<RuntimeLifecyclePort, "start">,
  ) {}

  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const lease = await this.ownership.acquire();
    try {
      await this.admission.verify();
      await this.inventory.requireEmpty();
    } catch {
      await lease.release();
      throw new Error("Managed runtime admission refused");
    }
    // Only release after a confirmed graceful shutdown. No finally release:
    // the supervisor may have retained running services on an ambiguous exit.
    await new SuperviseRuntime({
      start: (role) => this.services.start(role),
      waitForDrain: () => this.inventory.waitForDrain(),
    }).run(signal);
    await lease.release();
  }
}
