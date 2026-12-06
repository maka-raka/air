import { isAbsolute } from "node:path";
import type { PushProposal } from "../github/push-authorization-policy.js";
import { GitLeaseProtocol, GitLeaseTransport } from "./git-lease-transport.js";
import { QuarantinedCommitAncestryVerifier } from "./quarantined-commit-ancestry-verifier.js";

const Sha = /^[a-f0-9]{40}$/;

/** Called by the trusted broker only, after authorization and quarantine validation. */
export interface QuarantinedPushPublicationPort {
  publish(
    quarantineRepository: string,
    proposal: PushProposal,
  ): Promise<boolean>;
}

/**
 * Native Git publication proof against an operator-owned local bare target.
 * Both repositories are trusted, isolated paths, never selected by the agent.
 * No network transport or credentials are enabled in this implementation.
 */
export class QuarantinedGitPublisher implements QuarantinedPushPublicationPort {
  constructor(
    private readonly repositoryId: number,
    private readonly remote: string,
    private readonly ancestry = new QuarantinedCommitAncestryVerifier(),
    private readonly transport = new GitLeaseTransport(),
  ) {
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
      throw new Error("Invalid repository ID");
    }
    if (!isAbsolute(remote)) throw new Error("Expected absolute local remote");
  }

  async publish(
    quarantineRepository: string,
    proposal: PushProposal,
  ): Promise<boolean> {
    if (proposal.repositoryId !== this.repositoryId) return false;
    if (!Number.isSafeInteger(proposal.issue) || proposal.issue <= 0)
      return false;
    if (proposal.ref !== `refs/heads/air/issue-${proposal.issue}`) return false;
    if (!Sha.test(proposal.expectedHead) || !Sha.test(proposal.newHead))
      return false;
    if (proposal.expectedHead === proposal.newHead) return false;
    if (!isAbsolute(quarantineRepository)) return false;

    try {
      if (!(await this.transport.isBare(quarantineRepository))) return false;
      if (!(await this.transport.isBare(this.remote))) return false;
      // --force-with-lease checks the old ref but can permit non-fast-forward
      // writes. Independently verify ancestry before using the exact lease.
      if (
        !(await this.ancestry.verify(
          quarantineRepository,
          proposal.expectedHead,
          proposal.newHead,
        ))
      )
        return false;

      return await this.transport.push(quarantineRepository, proposal, {
        remote: this.remote,
        protocol: GitLeaseProtocol.File,
      });
    } catch {
      return false;
    }
  }
}
