import { constants } from "node:fs";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import type {
  BranchCheckpoint,
  BranchCheckpointPort,
} from "../../application/default-branch-integrity.js";
import {
  Ed25519RecordSigner,
  Ed25519RecordVerifier,
  SignatureDomain,
} from "../signature/record-signature.js";

const Sha = /^[a-f0-9]{40}$/;
const PrivateDirectory = 0o700;
const PrivateFile = 0o600;
const AccessMask = 0o777;
const Missing = "ENOENT";
const MaxBytes = 4096;
type Options = Readonly<{
  file: string;
  repositoryId: number;
  baseline: string;
  verifier: Ed25519RecordVerifier;
  signer?: Ed25519RecordSigner;
}>;

/** Trusted operator-owned file, signed in a distinct domain. Never mount in the agent. */
export class SignedBranchCheckpoint implements BranchCheckpointPort {
  private readonly verifier: Ed25519RecordVerifier;
  private readonly signer?: Ed25519RecordSigner;
  constructor(private readonly options: Options) {
    if (!isAbsolute(options.file) || resolve(options.file) !== options.file)
      throw new Error("Absolute checkpoint path required");
    if (!Sha.test(options.baseline))
      throw new Error("Invalid checkpoint baseline");
    if (
      !Number.isSafeInteger(options.repositoryId) ||
      options.repositoryId <= 0
    )
      throw new Error("Invalid repository identity");
    this.verifier = options.verifier.forDomain(SignatureDomain.BranchIntegrity);
    this.signer = options.signer?.forDomain(SignatureDomain.BranchIntegrity);
    if (
      this.signer &&
      this.signer.verifier.exportBase64() !== this.verifier.exportBase64()
    )
      throw new Error("Checkpoint signing key mismatch");
  }

  async load(): Promise<BranchCheckpoint | null> {
    await this.privateDirectory();
    const file = await open(
      this.options.file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === Missing) return null;
      throw error;
    });
    if (!file) return null;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error("Invalid checkpoint file");
      if (
        stat.uid !== process.getuid?.() ||
        (stat.mode & AccessMask) !== PrivateFile
      )
        throw new Error("Checkpoint must be private");
      if (stat.size > MaxBytes) throw new Error("Checkpoint too large");
      const bytes = Buffer.alloc(MaxBytes + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > MaxBytes) throw new Error("Checkpoint too large");
      const envelope = JSON.parse(
        bytes.subarray(0, bytesRead).toString("utf8"),
      ) as { encoded: string; signature: string };
      if (
        !this.verifier.verify(
          this.scope(),
          envelope.encoded,
          envelope.signature,
        )
      )
        throw new Error("Invalid checkpoint signature");
      const state = JSON.parse(envelope.encoded) as BranchCheckpoint & {
        baseline: string;
      };
      if (state.baseline !== this.options.baseline || !Sha.test(state.revision))
        throw new Error("Checkpoint baseline or revision mismatch");
      if (typeof state.blocked !== "boolean")
        throw new Error("Invalid checkpoint state");
      return { revision: state.revision, blocked: state.blocked };
    } finally {
      await file.close();
    }
  }

  async save(value: BranchCheckpoint): Promise<void> {
    if (!this.signer) throw new Error("Only operator may write checkpoint");
    if (!Sha.test(value.revision) || typeof value.blocked !== "boolean")
      throw new Error("Invalid checkpoint state");
    await this.privateDirectory();
    const encoded = JSON.stringify({
      ...value,
      baseline: this.options.baseline,
    });
    const signature = this.signer.sign(this.scope(), encoded);
    const temporary = this.options.file + "." + randomUUID();
    try {
      const file = await open(temporary, "wx", PrivateFile);
      try {
        await file.writeFile(JSON.stringify({ encoded, signature }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.options.file);
      const directory = await open(
        dirname(this.options.file),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private scope() {
    return { sourceId: this.options.repositoryId, issue: 0 };
  }

  private async privateDirectory(): Promise<void> {
    const dir = dirname(this.options.file);
    if ((await realpath(dir)) !== dir)
      throw new Error("Checkpoint directory must be canonical");
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.())
      throw new Error("Checkpoint directory must be owned");
    if ((stat.mode & AccessMask) !== PrivateDirectory)
      throw new Error("Checkpoint directory must be private");
  }
}
