import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RuntimeEvidence } from "../../application/verify-runtime-release.js";

const MaxManifestBytes = 16 * 1024;
const TimeoutMs = 60_000;
const Repository = "maka-raka/air";
const Signer = `${Repository}/.github/workflows/docker-distribution.yml`;
const exec = promisify(execFile);
type Run = (args: string[], cwd: string) => Promise<void>;

const runGh: Run = async (args, cwd) => {
  await exec("gh", args, {
    cwd,
    timeout: TimeoutMs,
    maxBuffer: 64 * 1024,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
      GH_TOKEN: process.env.GH_TOKEN,
      DOCKER_CONFIG: process.env.DOCKER_CONFIG,
      GH_HOST: "github.com",
      GH_PROMPT_DISABLED: "1",
    },
  });
};

/** Reads a bounded regular file, without following a final symlink. */
async function manifestBytes(path: string): Promise<Buffer> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MaxManifestBytes)
      throw new Error("Manifest must be a bounded regular file");
    const buffer = Buffer.alloc(MaxManifestBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MaxManifestBytes) throw new Error("Manifest too large");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** Uses a private snapshot: bytes verified by gh are the bytes returned. */
export class RuntimeAttestation implements RuntimeEvidence {
  constructor(private readonly run: Run = runGh) {}

  async readVerifiedManifest(path: string, commit: string): Promise<string> {
    const bytes = await manifestBytes(path);
    const directory = await mkdtemp(join(tmpdir(), "air-release-"));
    try {
      const snapshot = join(directory, "air-images.json");
      await writeFile(snapshot, bytes, { mode: 0o600, flag: "wx" });
      await this.verify(snapshot, commit, directory);
      return bytes.toString("utf8");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async verifyImage(image: string, commit: string): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "air-release-"));
    try {
      await this.verify(`oci://${image}`, commit, directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async verify(
    subject: string,
    commit: string,
    cwd: string,
  ): Promise<void> {
    try {
      await this.run(
        [
          "attestation",
          "verify",
          subject,
          "--repo",
          Repository,
          "--signer-workflow",
          Signer,
          "--source-ref",
          "refs/heads/main",
          "--source-digest",
          commit,
          "--deny-self-hosted-runners",
          "--hostname",
          "github.com",
        ],
        cwd,
      );
    } catch {
      throw new Error(
        "Release attestation verification failed; check gh authentication, version and approved commit",
      );
    }
  }
}
