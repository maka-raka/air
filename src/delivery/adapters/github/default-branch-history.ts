import {
  MergeEvidence,
  type BranchHistoryPort,
} from "../../application/default-branch-integrity.js";
import {
  GitHubRestClient,
  HttpMethod,
  invalidResponse,
  object,
} from "./github-rest-client.js";

const Sha = /^[a-f0-9]{40}$/;
const Branch = "main";
const Ref = "refs/heads/main";
const Commit = "commit";
function revision(value: unknown): string {
  if (typeof value !== "string" || !Sha.test(value))
    throw invalidResponse("Invalid branch revision");
  return value;
}
function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

/** Read both immutable repository identity and the exact configured default ref. */
export class GitHubDefaultBranchHistory implements BranchHistoryPort {
  constructor(
    private readonly client: GitHubRestClient,
    private readonly repositoryId: number,
  ) {}

  async head(): Promise<string> {
    const repo = await this.client.call(HttpMethod.Get, "");
    if (!object(repo) || repo.id !== this.repositoryId)
      throw invalidResponse("Repository identity mismatch");
    if (repo.default_branch !== Branch)
      throw invalidResponse("Expected main as default branch");
    const ref = await this.client.call(HttpMethod.Get, "/git/ref/heads/main");
    if (!object(ref) || ref.ref !== Ref)
      throw invalidResponse("Unexpected default ref");
    if (!object(ref.object)) throw invalidResponse("Missing branch revision");
    if (ref.object.type !== Commit)
      throw invalidResponse("Expected commit ref");
    return revision(ref.object.sha);
  }

  async firstParent(sha: string): Promise<string | null> {
    const commit = await this.client.call(
      HttpMethod.Get,
      `/git/commits/${revision(sha)}`,
    );
    if (!object(commit) || commit.sha !== sha)
      throw invalidResponse("Commit identity mismatch");
    if (!Array.isArray(commit.parents))
      throw invalidResponse("Missing commit parents");
    if (commit.parents.length === 0) return null;
    const first: unknown = commit.parents[0];
    if (!object(first)) throw invalidResponse("Invalid commit parent");
    return revision(first.sha);
  }

  /** No associated PR yet is `Pending`: GitHub indexes a merge commit's PR
   * asynchronously, seconds after the merge. */
  async approvedMerge(
    sha: string,
    approverIds: readonly number[],
  ): Promise<MergeEvidence> {
    const associations = await this.client.call(
      HttpMethod.Get,
      `/commits/${revision(sha)}/pulls?per_page=100`,
    );
    if (!Array.isArray(associations))
      throw invalidResponse("Missing merge evidence");
    if (associations.length === 0) return MergeEvidence.Pending;
    for (const candidate of associations) {
      if (!object(candidate) || !positive(candidate.number))
        throw invalidResponse("Invalid merge association");
      const details = await this.client.call(
        HttpMethod.Get,
        `/pulls/${candidate.number}`,
      );
      if (this.matches(details, sha, approverIds))
        return MergeEvidence.Approved;
    }
    return MergeEvidence.Unapproved;
  }

  private matches(
    data: unknown,
    sha: string,
    approverIds: readonly number[],
  ): boolean {
    if (!object(data) || data.merged !== true) return false;
    if (data.merge_commit_sha !== sha || !object(data.base)) return false;
    if (data.base.ref !== Branch || !object(data.base.repo)) return false;
    if (data.base.repo.id !== this.repositoryId || !object(data.merged_by))
      return false;
    return (
      positive(data.merged_by.id) && approverIds.includes(data.merged_by.id)
    );
  }
}
