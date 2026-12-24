import { RuntimeReadyMessage } from "../adapters/local/runtime-service-process.js";
import { RuntimeRole } from "../application/supervise-runtime.js";

export const SupervisedFlag = "--supervised";

/** The marker is accepted only with a parent IPC channel. No environment file
 * discovery or secret exchange happens through IPC. */
export class RuntimeWorkerChannel {
  readonly args: readonly string[];
  readonly supervised: boolean;
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private announced = false;

  constructor(role: RuntimeRole, args: readonly string[]) {
    this.supervised = args[0] === SupervisedFlag;
    if (this.supervised && !process.send)
      throw new Error("Supervised service requires a parent IPC channel");
    this.args = this.supervised ? args.slice(1) : args;
    this.signal = this.controller.signal;
    const stop = () => this.controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    // Stop intake on loss of supervisor; keep brokers serving existing agents.
    const intake = role === RuntimeRole.Poller || role === RuntimeRole.Queue;
    if (this.supervised && intake) process.once("disconnect", stop);
  }

  async run(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } finally {
      if (this.supervised && process.connected) process.disconnect?.();
    }
  }

  ready(): void {
    if (!this.supervised || this.announced) return;
    if (this.signal.aborted || !process.connected) return;
    this.announced = true;
    process.send?.(RuntimeReadyMessage, () => undefined);
  }
}
