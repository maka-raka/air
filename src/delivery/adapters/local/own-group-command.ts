import { spawn } from "node:child_process";

const Terminate = "SIGTERM";
const Success = 0;

export type OwnGroupOptions = Readonly<{
  env: NodeJS.ProcessEnv;
  /** No timeout when absent, as for `docker wait`. */
  timeoutMs?: number;
  maxBytes: number;
  /** Written to the child's standard input, which is closed after it. */
  input?: Buffer;
}>;

/**
 * Runs a command in its own process group and resolves with its standard
 * output, like `execFile`. Ctrl+C in the operator's terminal signals the
 * whole foreground group, so a child in that group could be killed before it
 * confirms what the supervisor waits for. A nonzero exit, a signal, a timeout
 * or too much output rejects.
 */
export async function runInOwnGroup(
  file: string,
  args: readonly string[],
  options: OwnGroupOptions,
): Promise<string> {
  return (await runBytesInOwnGroup(file, args, options)).toString("utf8");
}

/** As `runInOwnGroup`, with the standard output's exact bytes. */
export function runBytesInOwnGroup(
  file: string,
  args: readonly string[],
  options: OwnGroupOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      env: options.env,
      stdio: [options.input ? "pipe" : "ignore", "pipe", "ignore"],
      detached: true,
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill(Terminate);
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => stop(new Error("Command timed out")),
            options.timeoutMs,
          );
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > options.maxBytes) return stop(new Error("Output too large"));
      chunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      if (code !== Success) return reject(new Error("Command failed"));
      resolve(Buffer.concat(chunks));
    });
  });
}
