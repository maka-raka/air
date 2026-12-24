import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { SetupResult } from "../../application/setup-runtime.js";
import type {
  RuntimeLock,
  RuntimeProject,
  RuntimeProjectStore,
} from "../../application/setup-runtime.js";

const exec = promisify(execFile);
const StateDirectory = ".air";
const LockFile = "runtime.json";
const AlreadyExists = "EEXIST";
const Origin =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+\/[a-z0-9][a-z0-9_.-]*?)(?:\.git)?$/i;
const MaxLockBytes = 16 * 1024;
const UnsafeWriteBits = 0o022;

type Git = (args: string[], cwd: string) => Promise<string>;
const runGit: Git = async (args, cwd) => {
  try {
    return (
      await exec("git", args, {
        cwd,
        timeout: 5000,
        maxBuffer: 8192,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      })
    ).stdout.trim();
  } catch {
    throw new Error(
      "Cannot identify target repository; run setup at its root with a supported origin",
    );
  }
};

function exists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === AlreadyExists;
}

/** A local checkout hint, not a verified remote repository identity. */
export class LocalRuntimeProjectStore implements RuntimeProjectStore {
  constructor(
    private readonly cwd: string,
    private readonly git: Git = runGit,
  ) {}

  async identify(): Promise<RuntimeProject> {
    return this.identifyAt(await realpath(this.cwd));
  }

  private async identifyAt(root: string): Promise<RuntimeProject> {
    const gitRoot = await this.git(["rev-parse", "--show-toplevel"], root);
    if ((await realpath(gitRoot)) !== root)
      throw new Error("Run air setup at the target repository root");
    const origin = await this.git(
      ["config", "--local", "--no-includes", "--get", "remote.origin.url"],
      root,
    );
    const repository = Origin.exec(origin)?.[1]?.toLowerCase();
    if (!repository)
      throw new Error(
        "Unsupported origin; use a credential-free GitHub repository URL",
      );
    const hash = createHash("sha256")
      .update(root)
      .update("\0")
      .update(repository)
      .digest("hex");
    return { name: `air-${hash.slice(0, 24)}`, repository };
  }

  async save(lock: RuntimeLock): Promise<SetupResult> {
    const root = await realpath(this.cwd);
    await this.requireProject(root, lock);
    const directory = join(root, StateDirectory);
    await this.prepareDirectory(directory);
    const bytes = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`);
    if (bytes.length > MaxLockBytes) throw new Error("Runtime lock too large");
    const temporary = await mkdtemp(join(directory, "runtime-"));
    try {
      const staged = join(temporary, LockFile);
      const target = join(directory, LockFile);
      await writeFile(staged, bytes, { flag: "wx", mode: 0o600 });
      try {
        await link(staged, target);
        return SetupResult.Created;
      } catch (error) {
        if (!exists(error)) throw error;
      }
      return await this.compare(target, bytes);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async requireMatching(lock: RuntimeLock): Promise<void> {
    const root = await realpath(this.cwd);
    await this.requireProject(root, lock);
    const directory = join(root, StateDirectory);
    await this.checkDirectory(directory);
    const bytes = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`);
    if (bytes.length > MaxLockBytes) throw new Error("Runtime lock too large");
    await this.compare(join(directory, LockFile), bytes);
  }

  private async requireProject(root: string, lock: RuntimeLock): Promise<void> {
    const project = await this.identifyAt(root);
    if (
      project.name !== lock.project.name ||
      project.repository !== lock.project.repository
    )
      throw new Error("Target checkout changed during setup or planning");
  }

  private async prepareDirectory(path: string): Promise<void> {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!exists(error)) throw error;
    }
    await this.checkDirectory(path);
  }

  private async checkDirectory(path: string): Promise<void> {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("AIR state path must be a real directory");
    if (stat.mode & UnsafeWriteBits)
      throw new Error("AIR state directory is writable by other users");
    if (process.getuid && stat.uid !== process.getuid())
      throw new Error("AIR state directory must be owned by the operator");
  }

  private async compare(path: string, bytes: Buffer): Promise<SetupResult> {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== bytes.length)
        throw new Error("Runtime lock differs; no files overwritten");
      if (stat.mode & UnsafeWriteBits)
        throw new Error("Runtime lock is writable by other users");
      if (process.getuid && stat.uid !== process.getuid())
        throw new Error("Runtime lock must be owned by the operator");
      const actual = Buffer.alloc(bytes.length + 1);
      const { bytesRead } = await handle.read(actual, 0, actual.length, 0);
      if (
        bytesRead !== bytes.length ||
        !actual.subarray(0, bytesRead).equals(bytes)
      )
        throw new Error("Runtime lock differs; no files overwritten");
      return SetupResult.Unchanged;
    } finally {
      await handle.close();
    }
  }
}
