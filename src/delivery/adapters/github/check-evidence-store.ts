import { createHash, randomUUID } from "node:crypto";
import type {
  CheckEvidenceWriter,
  CheckRun,
} from "../../application/project-check.js";
import type {
  IssueCommentReader,
  IssueCommentWriter,
} from "./issue-comment-http-adapter.js";
import {
  SignatureDomain,
  type Ed25519RecordSigner,
  type Ed25519RecordVerifier,
} from "../signature/record-signature.js";

const Marker =
  /<!-- air:check-evidence (\{[^\n]*\}) sig=([A-Za-z0-9+/]+={0,2}) -->\s*$/;
const Digest = /^[a-f0-9]{64}$/;
const Sha = /^[a-f0-9]{40}$/;
const Prefix = "AIR check ";
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
type Evidence = Readonly<{
  pullRequest: number;
  sha: string;
  commandHash: string;
  passed: boolean;
  exitCode: number | null;
  at: string;
  nonce: string;
}>;
type Options = Readonly<{
  repositoryId: number;
  operatorId: number;
  verifier: Ed25519RecordVerifier;
  signer?: Ed25519RecordSigner;
  command?: string;
}>;

export class GitHubCheckEvidenceStore implements CheckEvidenceWriter {
  private readonly verifier: Ed25519RecordVerifier;
  private readonly signer?: Ed25519RecordSigner;
  constructor(
    private readonly comments: IssueCommentReader & IssueCommentWriter,
    private readonly options: Options,
  ) {
    this.verifier = options.verifier.forDomain(SignatureDomain.CheckEvidence);
    this.signer = options.signer?.forDomain(SignatureDomain.CheckEvidence);
    if (
      this.signer &&
      this.signer.verifier.exportBase64() !== this.verifier.exportBase64()
    )
      throw new Error("Check signing key mismatch");
  }

  async publish(
    issue: number,
    pullRequest: number,
    sha: string,
    run: CheckRun,
  ): Promise<string> {
    if (!this.signer || !this.options.command)
      throw new Error("Trusted check signer and command required");
    if (!Sha.test(sha)) throw new Error("Invalid revision");
    const evidence: Evidence = {
      pullRequest,
      sha,
      commandHash: hash(this.options.command),
      passed: run.passed,
      exitCode: run.exitCode,
      at: new Date().toISOString(),
      nonce: randomUUID(),
    };
    const encoded = JSON.stringify(evidence);
    const signature = this.signer.sign(
      { sourceId: this.options.repositoryId, issue },
      encoded,
    );
    await this.comments.post(
      issue,
      `AIR check result for #${pullRequest} at ${sha.slice(0, 12)}: ${run.passed ? "passed" : "failed"}\n\n<!-- air:check-evidence ${encoded} sig=${signature} -->`,
    );
    return Prefix + hash(encoded + "\n" + signature);
  }

  async passes(
    issue: number,
    pullRequest: number,
    sha: string,
    description: unknown,
  ): Promise<boolean> {
    if (typeof description !== "string" || !description.startsWith(Prefix))
      return false;
    const expected = description.slice(Prefix.length);
    if (!Digest.test(expected)) return false;
    const comments = await this.comments.list(issue);
    return comments.some((comment) => {
      if (comment.edited || comment.authorId !== this.options.operatorId)
        return false;
      if (comment.issue !== issue || comment.pullRequest) return false;
      const match = Marker.exec(comment.body);
      if (!match) return false;
      const [, encoded, signature] = match as unknown as [
        string,
        string,
        string,
      ];
      if (hash(encoded + "\n" + signature) !== expected) return false;
      if (
        !this.verifier.verify(
          { sourceId: this.options.repositoryId, issue },
          encoded,
          signature,
        )
      )
        return false;
      try {
        const data = JSON.parse(encoded) as Evidence;
        return (
          data.pullRequest === pullRequest &&
          data.sha === sha &&
          data.passed === true &&
          data.exitCode === 0 &&
          Digest.test(data.commandHash) &&
          Number.isFinite(Date.parse(data.at)) &&
          typeof data.nonce === "string"
        );
      } catch {
        return false;
      }
    });
  }
}
