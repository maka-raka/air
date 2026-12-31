import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type {
  PushApproval,
  TrustedPushApprovalPort,
} from "../github/github-trusted-push-evidence-provider.js";
import type { PushRequest } from "../github/trusted-push-broker.js";
import {
  Ed25519RecordSigner,
  Ed25519RecordVerifier,
  SignatureDomain,
} from "../signature/record-signature.js";

const MaxLifetimeMs = 15 * 60_000;
const MaxRecordBytes = 4096;
const Sha = /^[a-f0-9]{40}$/;
const PrivateMode = 0o700;
const PrivateFileMode = 0o600;
const AccessMask = 0o777;

type SignedApproval = PushApproval &
  Readonly<{ issuedAt: number; expiresAt: number }>;
/** A signed approval as it travels from the operator host (ADR-0019 §3). */
export type ApprovalEnvelope = Readonly<{ encoded: string; signature: string }>;

export type SignedPushApprovalOptions = Readonly<{
  directory: string;
  repositoryId: number;
  verifier: Ed25519RecordVerifier;
  signer?: Ed25519RecordSigner;
  now?: () => number;
}>;

/**
 * Operator writes signed approvals into a pre-created private directory.
 * The broker needs only the public key. Never mount this directory or
 * provision the signing key inside the untrusted agent runtime.
 */
export class SignedPushApprovalStore implements TrustedPushApprovalPort {
  private readonly directory: string;
  private readonly repositoryId: number;
  private readonly verifier: Ed25519RecordVerifier;
  private readonly signer?: Ed25519RecordSigner;
  private readonly now: () => number;

  constructor(options: SignedPushApprovalOptions) {
    if (!isAbsolute(options.directory))
      throw new Error("Approval directory must be absolute");
    if (
      !Number.isSafeInteger(options.repositoryId) ||
      options.repositoryId <= 0
    )
      throw new Error("Invalid repository ID");
    this.directory = options.directory;
    this.repositoryId = options.repositoryId;
    this.verifier = options.verifier.forDomain(SignatureDomain.PushApproval);
    this.signer = options.signer?.forDomain(SignatureDomain.PushApproval);
    if (
      this.signer &&
      this.signer.verifier.exportBase64() !== this.verifier.exportBase64()
    ) {
      throw new Error("Approval signing key does not match verifier");
    }
    this.now = options.now ?? Date.now;
  }

  /** Called only by the independently authenticated operator after review. */
  async approve(input: PushRequest, expiresAt: number): Promise<void> {
    const envelope = this.sign(input, expiresAt);
    if (!(await this.privateDirectory()))
      throw new Error("Approval directory is not private");
    await this.write(this.snapshot(input), envelope);
  }

  /** Signs without touching the directory: the host side of ADR-0019 §3. */
  sign(input: PushRequest, expiresAt: number): ApprovalEnvelope {
    if (!this.signer) throw new Error("Only the operator can write approvals");
    const request = this.snapshot(input);
    if (!this.validRequest(request))
      throw new Error("Invalid approval request");
    const approval: SignedApproval = {
      ...this.binding(request),
      issuedAt: this.now(),
      expiresAt,
    };
    if (!this.validTime(approval, approval.issuedAt))
      throw new Error("Invalid approval lifetime");
    const encoded = JSON.stringify(approval);
    return {
      encoded,
      signature: this.signer.sign(this.scope(request), encoded),
    };
  }

  /**
   * Stores an envelope signed elsewhere, after the same checks `approved`
   * makes. Needs only the public key; anything else is refused.
   */
  async import(envelope: ApprovalEnvelope): Promise<PushRequest> {
    const approval = this.decode(envelope.encoded);
    if (!approval) throw new Error("Invalid approval");
    const request = {
      repositoryId: approval.repositoryId,
      issue: approval.issue,
      ref: approval.ref,
      expectedHead: approval.expectedHead,
      newHead: approval.approvedCommit,
    };
    if (!this.validRequest(request)) throw new Error("Invalid approval");
    if (!this.validTime(approval, this.now()))
      throw new Error("Approval expired or not yet valid");
    if (
      !this.verifier.verify(
        this.scope(request),
        envelope.encoded,
        envelope.signature,
      )
    )
      throw new Error("Approval signature invalid");
    if (!(await this.privateDirectory()))
      throw new Error("Approval directory is not private");
    await this.write(request, envelope);
    return request;
  }

  private async write(
    request: PushRequest,
    envelope: ApprovalEnvelope,
  ): Promise<void> {
    const file = this.file(request);
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    const record = {
      encoded: envelope.encoded,
      signature: envelope.signature,
    };
    try {
      await writeFile(temporary, JSON.stringify(record), {
        flag: "wx",
        mode: PrivateFileMode,
      });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async approved(input: PushRequest): Promise<PushApproval | null> {
    const request = this.snapshot(input);
    if (!this.validRequest(request)) return null;
    try {
      if (!(await this.privateDirectory())) return null;
      const envelope = await this.read(this.file(request));
      if (!envelope) return null;
      if (
        !this.verifier.verify(
          this.scope(request),
          envelope.encoded,
          envelope.signature,
        )
      )
        return null;
      const approval = this.decode(envelope.encoded);
      if (!approval) return null;
      if (!this.matchesBinding(approval, request)) return null;
      if (!this.validTime(approval, this.now())) return null;
      return {
        repositoryId: approval.repositoryId,
        issue: approval.issue,
        ref: approval.ref,
        expectedHead: approval.expectedHead,
        approvedCommit: approval.approvedCommit,
      };
    } catch {
      return null;
    }
  }

  private snapshot(request: PushRequest): PushRequest {
    return {
      repositoryId: request.repositoryId,
      issue: request.issue,
      ref: request.ref,
      expectedHead: request.expectedHead,
      newHead: request.newHead,
    };
  }

  private validRequest(request: PushRequest): boolean {
    if (request.repositoryId !== this.repositoryId) return false;
    if (!Number.isSafeInteger(request.issue) || request.issue <= 0)
      return false;
    if (request.ref !== `refs/heads/air/issue-${request.issue}`) return false;
    if (!Sha.test(request.expectedHead) || !Sha.test(request.newHead))
      return false;
    return request.expectedHead !== request.newHead;
  }

  private binding(request: PushRequest): PushApproval {
    return {
      repositoryId: request.repositoryId,
      issue: request.issue,
      ref: request.ref,
      expectedHead: request.expectedHead,
      approvedCommit: request.newHead,
    };
  }

  private matchesBinding(
    approval: SignedApproval,
    request: PushRequest,
  ): boolean {
    const { issuedAt: _issuedAt, expiresAt: _expiresAt, ...binding } = approval;
    return JSON.stringify(binding) === JSON.stringify(this.binding(request));
  }

  private validTime(approval: SignedApproval, now: number): boolean {
    if (!Number.isSafeInteger(now) || now <= 0) return false;
    if (
      !Number.isSafeInteger(approval.issuedAt) ||
      !Number.isSafeInteger(approval.expiresAt)
    )
      return false;
    if (approval.issuedAt <= 0 || approval.issuedAt > now) return false;
    if (approval.expiresAt <= now || approval.expiresAt <= approval.issuedAt)
      return false;
    return approval.expiresAt - approval.issuedAt <= MaxLifetimeMs;
  }

  private scope(request: PushRequest) {
    return { sourceId: request.repositoryId, issue: request.issue };
  }

  private file(request: PushRequest): string {
    const digest = createHash("sha256")
      .update(JSON.stringify(this.binding(request)))
      .digest("hex");
    return join(this.directory, `${digest}.json`);
  }

  private async privateDirectory(): Promise<boolean> {
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || (stat.mode & AccessMask) !== PrivateMode)
      return false;
    return this.ownedByProcess(stat.uid);
  }

  private async read(path: string): Promise<ApprovalEnvelope | null> {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & AccessMask) !== PrivateFileMode)
        return null;
      if (!this.ownedByProcess(stat.uid)) return null;
      if (stat.size <= 0 || stat.size > MaxRecordBytes) return null;
      const bytes = Buffer.alloc(MaxRecordBytes + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size) return null;
      const parsed: unknown = JSON.parse(
        bytes.subarray(0, bytesRead).toString("utf8"),
      );
      if (!this.isObject(parsed)) return null;
      if (
        typeof parsed.encoded !== "string" ||
        typeof parsed.signature !== "string"
      )
        return null;
      return { encoded: parsed.encoded, signature: parsed.signature };
    } finally {
      await file.close();
    }
  }

  private decode(encoded: string): SignedApproval | null {
    const data: unknown = JSON.parse(encoded);
    if (!this.isObject(data)) return null;
    const {
      repositoryId,
      issue,
      ref,
      expectedHead,
      approvedCommit,
      issuedAt,
      expiresAt,
    } = data;
    if (typeof repositoryId !== "number" || typeof issue !== "number")
      return null;
    if (typeof ref !== "string" || typeof expectedHead !== "string")
      return null;
    if (typeof approvedCommit !== "string") return null;
    if (typeof issuedAt !== "number" || typeof expiresAt !== "number")
      return null;
    const approval = {
      repositoryId,
      issue,
      ref,
      expectedHead,
      approvedCommit,
      issuedAt,
      expiresAt,
    };
    // Only the canonical signed representation is accepted.
    if (JSON.stringify(approval) !== encoded) return null;
    return approval;
  }

  private ownedByProcess(uid: number): boolean {
    return process.getuid !== undefined && process.getuid() === uid;
  }

  private isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
}
