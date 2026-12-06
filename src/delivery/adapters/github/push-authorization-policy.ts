/** Authorization boundary for a future privileged GitHub push broker.
 * The agent supplies a proposal, never a write credential or authorization.
 */
export const PushDecisionReason = {
  InvalidRepository: "invalid-repository",
  InvalidIssue: "invalid-issue",
  InvalidRef: "invalid-ref",
  InvalidSha: "invalid-sha",
  StaleHead: "stale-head",
  Unauthorized: "unauthorized",
  ForbiddenPath: "forbidden-path",
} as const;

export type PushDecisionReason =
  (typeof PushDecisionReason)[keyof typeof PushDecisionReason];

export type PushProposal = Readonly<{
  repositoryId: number;
  issue: number;
  ref: string;
  expectedHead: string;
  newHead: string;
  changedPaths: readonly string[];
}>;

export type PushEvidence = Readonly<{
  authorized: boolean;
  repositoryId: number;
  issue: number;
  ref: string;
  currentHead: string;
  approvedCommit: string;
}>;

export type PushDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{ allowed: false; reason: PushDecisionReason }>;

const SHA = /^[a-f0-9]{40}$/;
const BRANCH = /^refs\/heads\/air\/issue-([1-9][0-9]*)$/;
const PATH_SEGMENT = { Current: ".", Parent: ".." } as const;
const PROTECTED = new Set([
  ".gitmodules",
  "CODEOWNERS",
  ".github/CODEOWNERS",
  "docs/CODEOWNERS",
  ".github/workflows",
]);

export class PushAuthorizationPolicy {
  authorize(proposal: PushProposal, evidence: PushEvidence): PushDecision {
    if (
      !Number.isSafeInteger(proposal.repositoryId) ||
      proposal.repositoryId <= 0
    ) {
      return { allowed: false, reason: PushDecisionReason.InvalidRepository };
    }
    if (!Number.isSafeInteger(proposal.issue) || proposal.issue <= 0) {
      return { allowed: false, reason: PushDecisionReason.InvalidIssue };
    }
    const match = BRANCH.exec(proposal.ref);
    if (!match || Number(match[1]) !== proposal.issue) {
      return { allowed: false, reason: PushDecisionReason.InvalidRef };
    }
    if (!SHA.test(proposal.expectedHead) || !SHA.test(proposal.newHead)) {
      return { allowed: false, reason: PushDecisionReason.InvalidSha };
    }
    if (proposal.expectedHead === proposal.newHead) {
      return { allowed: false, reason: PushDecisionReason.InvalidSha };
    }
    if (evidence.currentHead !== proposal.expectedHead) {
      return { allowed: false, reason: PushDecisionReason.StaleHead };
    }
    if (!this.matchesAuthorization(proposal, evidence)) {
      return { allowed: false, reason: PushDecisionReason.Unauthorized };
    }
    if (proposal.changedPaths.some((path) => this.isProtectedPath(path))) {
      return { allowed: false, reason: PushDecisionReason.ForbiddenPath };
    }
    return { allowed: true };
  }

  private matchesAuthorization(
    proposal: PushProposal,
    evidence: PushEvidence,
  ): boolean {
    if (!evidence.authorized) return false;
    if (evidence.repositoryId !== proposal.repositoryId) return false;
    if (evidence.issue !== proposal.issue) return false;
    if (evidence.ref !== proposal.ref) return false;
    return evidence.approvedCommit === proposal.newHead;
  }

  private isProtectedPath(path: string): boolean {
    if (path.length === 0 || path.startsWith("/")) return true;
    if (path.includes("\\")) return true;
    const segments = path.split("/");
    if (segments.includes(PATH_SEGMENT.Parent)) return true;
    if (segments.includes(PATH_SEGMENT.Current)) return true;
    return path.startsWith(".github/workflows/") || PROTECTED.has(path);
  }
}
