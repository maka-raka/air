import { lstat, realpath } from "node:fs/promises";
import { request } from "node:http";
import { isAbsolute, join, resolve, sep } from "node:path";
import { StatusCodes } from "http-status-codes";

export const CommandBrokerControl = {
  Method: "POST",
  Socket: "lifecycle.sock",
  Path: /^\/v2\/(ensure|confirm)\/([1-9][0-9]*)\/([1-9][0-9]*)\/([a-f0-9-]{36})$/,
  ReconcilePath: /^\/v2\/(snapshot|reconcile)\/([1-9][0-9]*)\/([a-f0-9-]{36})$/,
  SealPath: /^\/v2\/seal\/([1-9][0-9]*)$/,
  Snapshot: "snapshot",
  MaxSnapshotBytes: 65536,
  Ensure: "ensure",
  Confirm: "confirm",
} as const;

export function validLaunchAttempt(value: string): boolean {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
    value,
  );
}

export function validControlId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0;
}

/** A malformed inventory must never become an empty retention set. */
export function retainedIssueIds(value: unknown): readonly number[] {
  if (!Array.isArray(value)) throw new Error("Invalid retention snapshot");
  if (!value.every((id) => typeof id === "number" && validControlId(id)))
    throw new Error("Invalid retention issue");
  if (new Set(value).size !== value.length)
    throw new Error("Duplicate retention issue");
  return value as number[];
}

export function requireSeparateControlRoot(
  root: string,
  control: string,
): void {
  if (!isAbsolute(root) || resolve(root) !== root)
    throw new Error("Invalid command root");
  if (!isAbsolute(control) || resolve(control) !== control)
    throw new Error("Invalid control root");
  if (root === control || control.startsWith(root + sep))
    throw new Error("Control root overlaps command root");
  if (root.startsWith(control + sep) || root === sep)
    throw new Error("Control root overlaps command root");
  if (control === sep) throw new Error("Invalid control root");
}

export async function verifyControlDirectory(directory: string): Promise<void> {
  if ((await realpath(directory)) !== directory)
    throw new Error("Control directory must be canonical");
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.())
    throw new Error("Control directory must be owned");
  if ((info.mode & 0o777) !== 0o700)
    throw new Error("Control directory must be private");
}

/** Host-only lifecycle client. No command credentials or caller-selected paths. */
export class CommandBrokerControlClient {
  constructor(
    private readonly directory: string,
    private readonly repositoryId: number,
  ) {
    if (!validControlId(repositoryId)) throw new Error("Invalid repository");
    if (!isAbsolute(directory) || resolve(directory) !== directory)
      throw new Error("Invalid control directory");
  }

  async ensure(issue: number, attempt: string): Promise<void> {
    if (!validControlId(issue) || !validLaunchAttempt(attempt))
      throw new Error("Invalid launch identity");
    await this.call(`/v2/ensure/${this.repositoryId}/${issue}/${attempt}`, "");
  }

  async confirm(issue: number, attempt: string): Promise<void> {
    if (!validControlId(issue) || !validLaunchAttempt(attempt))
      throw new Error("Invalid launch identity");
    await this.call(`/v2/confirm/${this.repositoryId}/${issue}/${attempt}`, "");
  }

  async beginReconciliation(snapshot: string): Promise<void> {
    if (!validLaunchAttempt(snapshot)) throw new Error("Invalid snapshot ID");
    await this.call(`/v2/snapshot/${this.repositoryId}/${snapshot}`, "");
  }

  async reconcile(
    snapshot: string,
    retained: readonly number[],
  ): Promise<void> {
    if (!validLaunchAttempt(snapshot)) throw new Error("Invalid snapshot ID");
    const body = JSON.stringify(retainedIssueIds(retained));
    if (Buffer.byteLength(body) > CommandBrokerControl.MaxSnapshotBytes)
      throw new Error("Retention snapshot too large");
    await this.call(`/v2/reconcile/${this.repositoryId}/${snapshot}`, body);
  }

  /** Irreversible for this broker process; only the trusted supervisor calls it. */
  async sealForDrain(): Promise<void> {
    await this.call(`/v2/seal/${this.repositoryId}`, "");
  }

  private async call(path: string, body: string): Promise<void> {
    await verifyControlDirectory(this.directory);
    const socket = join(this.directory, CommandBrokerControl.Socket);
    const info = await lstat(socket);
    if (!info.isSocket() || info.uid !== process.getuid?.())
      throw new Error("Control socket must be owned");
    if ((info.mode & 0o777) !== 0o600)
      throw new Error("Control socket must be private");
    if ((await realpath(socket)) !== socket)
      throw new Error("Control socket must be canonical");
    await this.send(socket, path, body);
  }

  private send(socketPath: string, path: string, body: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const call = request(
        {
          socketPath,
          method: CommandBrokerControl.Method,
          path,
          headers: {
            "Content-Length": Buffer.byteLength(body),
            Connection: "close",
          },
        },
        (response) => {
          response.resume();
          if (response.statusCode !== StatusCodes.NO_CONTENT) {
            response.destroy();
            reject(new Error("Command broker provisioning refused"));
            return;
          }
          response.once("end", () => {
            if (!response.complete)
              reject(new Error("Incomplete control reply"));
            else resolve();
          });
          response.once("error", reject);
        },
      );
      const timer = setTimeout(
        () => call.destroy(new Error("Control request timeout")),
        5000,
      );
      call.once("error", reject);
      call.once("close", () => clearTimeout(timer));
      call.end(body);
    });
  }
}
