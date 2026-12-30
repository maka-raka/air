import type {
  PushApproval,
  TrustedPushApprovalPort,
} from "./github-trusted-push-evidence-provider.js";
import { GitHubRestClient, HttpMethod, object } from "./github-rest-client.js";
import type {
  PushProposal,
  PushEvidence,
} from "./push-authorization-policy.js";
import { TrustedPushEvidenceProvider } from "../local/trusted-push-broker.js";

const Sha = /^[a-f0-9]{40}$/;

/**
 * The quarantine contains the new commit; GitHub need not know this commit.
 * Read only the existing remote ref and repository identity, and resolve
 * authorization separately from the operator-owned approval source.
 */
export class GitHubQuarantinePushEvidenceProvider extends TrustedPushEvidenceProvider {
  constructor(
    private readonly github: GitHubRestClient,
    private readonly approvals: TrustedPushApprovalPort,
    private readonly repositoryId: number,
  ) {
    super();
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
      throw new Error("Invalid repository ID");
  }

  override async load(proposal: PushProposal): Promise<PushEvidence | null> {
    if (!this.validProposal(proposal)) return null;
    try {
      if (
        !this.matchesApproval(await this.approvals.approved(proposal), proposal)
      )
        return null;
      if (!(await this.matchesRemote(proposal))) return null;
      // A signed approval may expire or be removed during network I/O.
      const approval = await this.approvals.approved(proposal);
      if (!this.matchesApproval(approval, proposal)) return null;
      return {
        authorized: true,
        repositoryId: approval.repositoryId,
        issue: approval.issue,
        ref: approval.ref,
        currentHead: proposal.expectedHead,
        approvedCommit: approval.approvedCommit,
      };
    } catch {
      return null;
    }
  }

  /** The same remote checks as `load`, with no approval: validation only. */
  override async candidate(
    proposal: PushProposal,
  ): Promise<PushEvidence | null> {
    if (!this.validProposal(proposal)) return null;
    try {
      if (!(await this.matchesRemote(proposal))) return null;
      return {
        authorized: true,
        repositoryId: this.repositoryId,
        issue: proposal.issue,
        ref: proposal.ref,
        currentHead: proposal.expectedHead,
        approvedCommit: proposal.newHead,
      };
    } catch {
      return null;
    }
  }

  private async matchesRemote(proposal: PushProposal): Promise<boolean> {
    if (!(await this.matchesRepository())) return false;
    const branch = proposal.ref.slice("refs/heads/".length);
    const refData = await this.github.call(
      HttpMethod.Get,
      `/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    if (!object(refData) || !object(refData.object)) return false;
    if (refData.ref !== proposal.ref) return false;
    if (refData.object.sha !== proposal.expectedHead) return false;
    return this.matchesRepository();
  }

  private validProposal(proposal: PushProposal): boolean {
    if (proposal.repositoryId !== this.repositoryId) return false;
    if (!Number.isSafeInteger(proposal.issue) || proposal.issue <= 0)
      return false;
    if (proposal.ref !== `refs/heads/air/issue-${proposal.issue}`) return false;
    if (!Sha.test(proposal.expectedHead) || !Sha.test(proposal.newHead))
      return false;
    return proposal.expectedHead !== proposal.newHead;
  }

  private matchesApproval(
    approval: PushApproval | null,
    proposal: PushProposal,
  ): approval is PushApproval {
    if (!approval || approval.repositoryId !== this.repositoryId) return false;
    if (approval.issue !== proposal.issue || approval.ref !== proposal.ref)
      return false;
    return (
      approval.expectedHead === proposal.expectedHead &&
      approval.approvedCommit === proposal.newHead
    );
  }

  private async matchesRepository(): Promise<boolean> {
    const repository = await this.github.call(HttpMethod.Get, "");
    return object(repository) && repository.id === this.repositoryId;
  }
}
