import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { PushProposal } from "../github/push-authorization-policy.js";

const execute = promisify(execFile);
const Sha = /^[a-f0-9]{40}$/;
const GitValue = { True: "true", False: "false", Commit: "commit" } as const;
const MaxBundleBytes = 32 * 1024 * 1024;
const PrivateDirectory = 0o700;
const PrivateFile = 0o600;
const AccessMask = 0o777;

export interface QuarantineSession {
  readonly bundlePath: string;
  readonly repository: string;
  dispose(): Promise<void>;
}

export interface QuarantineSessionFactory {
  open(bundlePath: string, proposal: PushProposal): Promise<QuarantineSession>;
}

/**
 * The configured root and seed repository (including their ancestors) must
 * be operator-controlled and inaccessible for writes by the agent.
 * Only an independently approved expected SHA is seeded; no agent Git config,
 * refs, hooks or object alternates are copied.
 */
export class GitQuarantineSessionFactory implements QuarantineSessionFactory {
  constructor(
    private readonly root: string,
    private readonly seedRepository: string,
    private readonly repositoryId: number,
  ) {
    if (!isAbsolute(root) || !isAbsolute(seedRepository))
      throw new Error("Quarantine paths must be absolute");
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
      throw new Error("Invalid repository ID");
  }

  async open(
    bundlePath: string,
    proposal: PushProposal,
  ): Promise<QuarantineSession> {
    if (
      proposal.repositoryId !== this.repositoryId ||
      !Sha.test(proposal.expectedHead)
    )
      throw new Error("Invalid seed identity");
    if (!isAbsolute(bundlePath))
      throw new Error("Bundle path must be absolute");
    const root = await lstat(this.root);
    if (!root.isDirectory() || (root.mode & AccessMask) !== PrivateDirectory)
      throw new Error("Quarantine root is not private");
    if (!this.owned(root.uid)) throw new Error("Quarantine root is not owned");
    const seed = await lstat(this.seedRepository);
    if (!seed.isDirectory() || (seed.mode & 0o022) !== 0)
      throw new Error("Seed repository is not trusted");
    if (!this.owned(seed.uid)) throw new Error("Seed repository is not owned");
    const directory = await mkdtemp(join(this.root, "request-"));
    const repository = join(directory, "repository.git");
    const snapshot = join(directory, "proposal.bundle");
    const dispose = () => rm(directory, { recursive: true, force: true });
    try {
      await this.copyBundle(bundlePath, snapshot);
      await this.seed(repository, proposal.expectedHead);
      return Object.freeze({ bundlePath: snapshot, repository, dispose });
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  private owned(uid: number): boolean {
    return process.getuid !== undefined && process.getuid() === uid;
  }

  private async copyBundle(source: string, destination: string): Promise<void> {
    const file = await open(
      source,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1)
        throw new Error("Bundle must be a regular non-linked file");
      if (before.size <= 0 || before.size > MaxBundleBytes)
        throw new Error("Bundle exceeds size budget");
      const bytes = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const after = await file.stat();
      if (offset !== before.size || after.size !== before.size)
        throw new Error("Bundle changed during snapshot");
      if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
        throw new Error("Bundle changed during snapshot");
      if (after.nlink !== 1) throw new Error("Bundle link count changed");
      await writeFile(destination, bytes.subarray(0, offset), {
        mode: PrivateFile,
        flag: "wx",
      });
    } finally {
      await file.close();
    }
  }

  private async seed(repository: string, expectedHead: string): Promise<void> {
    const bare = await this.git([
      "--git-dir",
      this.seedRepository,
      "rev-parse",
      "--is-bare-repository",
    ]);
    if (bare !== GitValue.True) throw new Error("Seed must be bare");
    const shallow = await this.git([
      "--git-dir",
      this.seedRepository,
      "rev-parse",
      "--is-shallow-repository",
    ]);
    if (shallow !== GitValue.False) throw new Error("Seed must be complete");
    const type = await this.git([
      "--git-dir",
      this.seedRepository,
      "cat-file",
      "-t",
      expectedHead,
    ]);
    if (type !== GitValue.Commit) throw new Error("Seed must be a commit");
    await this.git(["init", "--bare", "--template=", repository]);
    await this.git([
      "--git-dir",
      repository,
      "-c",
      "protocol.file.allow=always",
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--",
      this.seedRepository,
      expectedHead,
    ]);
    const imported = await this.git([
      "--git-dir",
      repository,
      "cat-file",
      "-t",
      expectedHead,
    ]);
    if (imported !== GitValue.Commit)
      throw new Error("Seed commit is unavailable");
  }

  private async git(args: readonly string[]): Promise<string> {
    const { stdout } = await execute(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args],
      {
        timeout: 30_000,
        maxBuffer: 128 * 1024,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    return stdout.trim();
  }
}
