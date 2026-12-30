import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { PushRequest } from "../github/trusted-push-broker.js";
import { PushBundleProtocol } from "./push-bundle-protocol.js";

export const MaxPushBundleBytes = PushBundleProtocol.MaxBundleBytes;
const PrivateDirectory = 0o700;
const PrivateFile = 0o600;
const PermissionMask = 0o777;
const Sha = /^[a-f0-9]{40}$/;
const ProposalFields = "expectedHead,issue,newHead,ref,repositoryId";

export const IngressResult = {
  Published: "published",
  Held: "held",
  Denied: "denied",
  Invalid: "invalid",
  Busy: "busy",
  Unavailable: "unavailable",
} as const;
export type IngressResult = (typeof IngressResult)[keyof typeof IngressResult];

/** What the trusted broker did with one submitted bundle (ADR-0019 §1). */
export const SubmissionOutcome = {
  Published: "published",
  /** Validated and kept until an exact-commit approval arrives. */
  Held: "held",
  Denied: "denied",
  /** The held store is full; nothing was kept. */
  Full: "full",
  /** Publication may have happened; reconcile the remote ref. */
  Unavailable: "unavailable",
} as const;
export type SubmissionOutcome =
  (typeof SubmissionOutcome)[keyof typeof SubmissionOutcome];

export interface BundleSubmissionPort {
  submit(input: {
    bundlePath: string;
    proposal: PushRequest;
  }): Promise<SubmissionOutcome>;
}

const Results: Readonly<Record<SubmissionOutcome, IngressResult>> = {
  [SubmissionOutcome.Published]: IngressResult.Published,
  [SubmissionOutcome.Held]: IngressResult.Held,
  [SubmissionOutcome.Denied]: IngressResult.Denied,
  [SubmissionOutcome.Full]: IngressResult.Busy,
  [SubmissionOutcome.Unavailable]: IngressResult.Unavailable,
};

/** Never selects a file or directory named by an untrusted sender. */
export class TrustedBundleIngress {
  private busy = false;

  constructor(
    private readonly root: string,
    private readonly repositoryId: number,
    private readonly broker: BundleSubmissionPort,
  ) {
    if (!isAbsolute(root)) throw new Error("Ingress root must be absolute");
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
      throw new Error("Invalid repository ID");
  }

  async submit(
    metadata: unknown,
    size: number,
    body: AsyncIterable<unknown>,
  ): Promise<IngressResult> {
    const proposal = this.parse(metadata);
    if (!proposal || !this.validSize(size)) return IngressResult.Invalid;
    if (this.busy) return IngressResult.Busy;
    this.busy = true;
    let directory: string | undefined;
    let result: IngressResult;
    try {
      await this.verifyRoot();
      directory = await mkdtemp(join(this.root, "ingress-"));
      const bundlePath = join(directory, "proposal.bundle");
      result = await this.receive(bundlePath, size, body, proposal);
    } catch {
      result = IngressResult.Unavailable;
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } catch {
        // Publication may have occurred. The caller must reconcile the ref.
        result = IngressResult.Unavailable;
      } finally {
        this.busy = false;
      }
    }
    return result;
  }

  private parse(value: unknown): PushRequest | null {
    if (!value || typeof value !== "object") return null;
    if (Array.isArray(value)) return null;
    const fields = value as Record<string, unknown>;
    if (Object.keys(fields).sort().join(",") !== ProposalFields) return null;
    const { repositoryId, issue, ref, expectedHead, newHead } = fields;
    if (repositoryId !== this.repositoryId) return null;
    if (typeof issue !== "number" || !Number.isSafeInteger(issue)) return null;
    if (issue <= 0 || ref !== `refs/heads/air/issue-${issue}`) return null;
    if (typeof expectedHead !== "string" || !Sha.test(expectedHead))
      return null;
    if (typeof newHead !== "string" || !Sha.test(newHead)) return null;
    if (expectedHead === newHead) return null;
    return Object.freeze({ repositoryId, issue, ref, expectedHead, newHead });
  }

  private validSize(size: number): boolean {
    return Number.isSafeInteger(size) && size > 0 && size <= MaxPushBundleBytes;
  }

  private async verifyRoot(): Promise<void> {
    const info = await lstat(this.root);
    if (!info.isDirectory()) throw new Error("Ingress root is not a directory");
    if ((info.mode & PermissionMask) !== PrivateDirectory)
      throw new Error("Ingress root is not private");
    if (process.getuid === undefined || process.getuid() !== info.uid)
      throw new Error("Ingress root is not owned");
  }

  private async receive(
    bundlePath: string,
    size: number,
    body: AsyncIterable<unknown>,
    proposal: PushRequest,
  ): Promise<IngressResult> {
    const complete = await this.snapshot(bundlePath, size, body);
    if (!complete) return IngressResult.Invalid;
    return Results[await this.broker.submit({ bundlePath, proposal })];
  }

  private async snapshot(
    path: string,
    size: number,
    body: AsyncIterable<unknown>,
  ): Promise<boolean> {
    const file = await open(path, "wx", PrivateFile);
    try {
      let received = 0;
      for await (const chunk of body) {
        if (!Buffer.isBuffer(chunk)) return false;
        received += chunk.length;
        if (received > size) return false;
        await file.writeFile(chunk);
      }
      return received === size;
    } finally {
      await file.close();
    }
  }
}
