import { lstat, mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE_EXISTS = "EEXIST";
const LOCK_NAME = ".launcher-round.lock";
const OWNER_NAME = ".launcher-owner";

/** Coordinates updated launchers sharing one trusted local queue directory.
 * A crashed holder leaves the lock in place for operator reconciliation. */
export class FileLaunchQueueOwnership {
  constructor(
    private readonly directory: string,
    private readonly owner: string,
  ) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    const lock = join(this.directory, LOCK_NAME);
    await mkdir(lock, { mode: 0o700 });
    try {
      await this.claimOwner();
      return await operation();
    } finally {
      await rmdir(lock);
    }
  }

  private async claimOwner(): Promise<void> {
    const path = join(this.directory, OWNER_NAME);
    try {
      await writeFile(path, this.owner + "\n", { flag: "wx", mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== FILE_EXISTS) throw error;
    }
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("Invalid launch queue owner");
    if ((await readFile(path, "utf8")) !== this.owner + "\n")
      throw new Error("Launch queue belongs to another launcher");
  }
}
