import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { RuntimeOwnershipPort } from "../../application/run-managed-runtime.js";

const RootName = ".air-managed-runtime";
const AlreadyExists = "EEXIST";
const Missing = "ENOENT";
const PrivateMode = 0o700;

async function ownedDirectory(path: string, privateMode: boolean) {
  if ((await realpath(path)) !== path)
    throw new Error("Runtime ownership directory must be canonical");
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.())
    throw new Error("Runtime ownership directory must be owned");
  if ((info.mode & 0o022) !== 0)
    throw new Error(
      "Runtime ownership directory must not be writable by others",
    );
  if (privateMode && (info.mode & 0o777) !== PrivateMode)
    throw new Error("Runtime ownership directory must be private");
  return info;
}

/** One managed runtime per immutable repository ID and OS user, even when
 * checkouts or Docker sockets differ. Crash locks are never auto-reclaimed. */
export class FileRuntimeOwnership implements RuntimeOwnershipPort {
  constructor(
    private readonly home: string,
    private readonly repositoryId: number,
  ) {
    if (!isAbsolute(home) || resolve(home) !== home)
      throw new Error("Expected canonical operator home");
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
      throw new Error("Invalid repository ID");
  }

  controlPath(): string {
    return join(this.home, RootName, String(this.repositoryId), "ctl");
  }

  /** Where a run stages files the engine bind-mounts: the private root,
   * never the per-run lock directory. Docker Desktop keeps a stale view of
   * a directory removed and recreated under the same name, and refuses to
   * mount files beneath it; the root is created once and never removed. */
  stagingDirectory(): string {
    return join(this.home, RootName);
  }

  async hasOwnership(): Promise<boolean> {
    await ownedDirectory(this.home, false);
    const root = join(this.home, RootName);
    if (!(await this.exists(root))) return false;
    await ownedDirectory(root, true);
    const lock = join(root, String(this.repositoryId));
    if (!(await this.exists(lock))) return false;
    await ownedDirectory(lock, true);
    return true;
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Missing) return false;
      throw error;
    }
  }

  async acquire() {
    await ownedDirectory(this.home, false);
    const root = join(this.home, RootName);
    try {
      await mkdir(root, { mode: PrivateMode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== AlreadyExists) throw error;
    }
    await ownedDirectory(root, true);
    const lock = join(root, String(this.repositoryId));
    try {
      await mkdir(lock, { mode: PrivateMode });
    } catch {
      throw new Error(
        "Managed runtime ownership unavailable; reconcile manually",
      );
    }
    const identity = await ownedDirectory(lock, true);
    let released = false;
    return {
      release: async () => {
        if (released) throw new Error("Runtime ownership already released");
        await ownedDirectory(root, true);
        const current = await ownedDirectory(lock, true);
        if (current.dev !== identity.dev || current.ino !== identity.ino)
          throw new Error("Runtime ownership changed; reconcile manually");
        await rmdir(lock);
        released = true;
      },
    };
  }
}
