import { fork, type ChildProcess } from "node:child_process";
import { isAbsolute } from "node:path";
import type { RuntimeService } from "../../application/supervise-runtime.js";

export const RuntimeReadyMessage = "air-runtime-ready";
const Terminate = "SIGTERM";
const ReadyTimeout = 120_000;
const StopTimeout = 120_000;

type Options = Readonly<{
  entry: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
}>;

/** A single owned foreground-supervised process. No shell, inherited environment,
 * node flags, raw logs, process-group signals or automatic kill escalation. */
export class RuntimeServiceProcess implements RuntimeService {
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  private readonly child: ChildProcess;
  private terminated = false;
  private stopRequested = false;
  private cleanExit = false;
  private stopping?: Promise<void>;

  constructor(private readonly options: Options) {
    if (!isAbsolute(options.entry) || !isAbsolute(options.cwd))
      throw new Error("Expected absolute trusted process paths");
    this.child = fork(options.entry, [...options.args], {
      cwd: options.cwd,
      env: { ...options.env },
      execArgv: [],
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.exited = new Promise<void>((resolve) => {
      const terminated = (clean: boolean) => {
        this.cleanExit = clean;
        this.terminated = true;
        resolve();
      };
      this.child.once("exit", (code, signal) => {
        terminated(this.stopRequested && code === 0 && signal === null);
      });
      this.child.on("error", () => {
        if (this.child.pid === undefined) terminated(true);
      });
    });
    this.ready = this.awaitReady();
  }

  private awaitReady(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const finish = (success: boolean) => {
        clearTimeout(timer);
        this.child.removeListener("message", message);
        this.child.removeListener("error", failed);
        this.child.removeListener("disconnect", failed);
        if (success) resolve();
        else reject(new Error("Managed service readiness unconfirmed"));
      };
      const failed = () => finish(false);
      const message = (value: unknown) => {
        if (value !== RuntimeReadyMessage) return;
        finish(true);
      };
      const timer = setTimeout(
        failed,
        this.options.readyTimeoutMs ?? ReadyTimeout,
      );
      this.child.on("message", message);
      this.child.once("error", failed);
      this.child.once("disconnect", failed);
      void this.exited.then(failed);
    });
  }

  stop(): Promise<void> {
    this.stopping ??= this.gracefulStop();
    return this.stopping;
  }

  private requireCleanExit(): void {
    if (!this.cleanExit) throw new Error("Managed service stop unconfirmed");
  }

  private async gracefulStop(): Promise<void> {
    if (this.terminated) return this.requireCleanExit();
    this.stopRequested = true;
    if (!this.child.kill(Terminate))
      throw new Error("Managed service stop unconfirmed");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Managed service stop unconfirmed")),
            this.options.stopTimeoutMs ?? StopTimeout,
          );
        }),
      ]);
      this.requireCleanExit();
    } finally {
      clearTimeout(timer);
    }
  }
}
