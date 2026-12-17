import { StatusCodes } from "http-status-codes";
import type { GitHubAppTokenIssuer } from "./github-app-privileged-writer.js";
import { GitHubIssueState } from "./github-protocol.js";
import {
  GitHubApiError,
  GitHubRestClient,
  HttpMethod,
  object,
  type HttpRequest,
} from "./github-rest-client.js";

export const BranchProvisionResult = {
  Created: "created",
  AlreadyPresent: "already-present",
  Refused: "refused",
} as const;

export type BranchProvisionResult =
  (typeof BranchProvisionResult)[keyof typeof BranchProvisionResult];

type Repository = Readonly<{
  owner: string;
  repo: string;
  repositoryId: number;
}>;

type Transport = Readonly<{
  request?: HttpRequest;
  now?: () => number;
}>;

type Writer = Readonly<{
  client: GitHubRestClient;
  expiresAt: number;
}>;

const Sha = /^[a-f0-9]{40}$/;
const BranchSegment = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const IssueBranchPrefix = "air/issue-";
const RefPrefix = "refs/heads/";
const CommitType = "commit";
const MinValidityMs = 30_000;
const MaxValidityMs = 3_660_000;

function branchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

function head(value: unknown, branch: string): string | null {
  if (!object(value) || value.ref !== RefPrefix + branch) return null;
  const commit = value.object;
  if (!object(commit) || commit.type !== CommitType) return null;
  if (typeof commit.sha !== "string" || !Sha.test(commit.sha)) return null;
  return commit.sha;
}

/**
 * Trusted, manual bootstrap of one issue ref, never a push or ref update.
 * Only the current default ref at an explicitly pinned SHA may seed it.
 * The write credential stays inside the adapter and is scoped by the issuer.
 */
export class GitHubIssueBranchProvisioner {
  private readonly reader: GitHubRestClient;
  private readonly request: HttpRequest;
  private readonly now: () => number;

  constructor(
    private readonly repository: Repository,
    readToken: string,
    private readonly issuer: GitHubAppTokenIssuer,
    transport: Transport = {},
  ) {
    if (!Number.isSafeInteger(repository.repositoryId))
      throw new Error("Invalid repository ID");
    if (repository.repositoryId <= 0) throw new Error("Invalid repository ID");
    this.request =
      transport.request ??
      ((url, init) => fetch(url, { ...init, redirect: "error" }));
    this.now = transport.now ?? Date.now;
    this.reader = this.client(readToken);
  }

  async provision(
    issue: number,
    expectedBase: string,
  ): Promise<BranchProvisionResult> {
    if (!Number.isSafeInteger(issue) || issue <= 0)
      return BranchProvisionResult.Refused;
    if (!Sha.test(expectedBase)) return BranchProvisionResult.Refused;
    try {
      return await this.create(issue, expectedBase);
    } catch {
      // No retry, upstream response, credential, or exception escapes.
      return BranchProvisionResult.Refused;
    }
  }

  private async create(
    issue: number,
    expectedBase: string,
  ): Promise<BranchProvisionResult> {
    const base = await this.defaultBranch(this.reader);
    if (!base) return BranchProvisionResult.Refused;
    if (!(await this.isOpenIssue(issue))) return BranchProvisionResult.Refused;
    if ((await this.readHead(this.reader, base)) !== expectedBase)
      return BranchProvisionResult.Refused;
    const branch = IssueBranchPrefix + issue;
    const existing = await this.readHead(this.reader, branch);
    if (existing !== null) return this.existing(existing, expectedBase);

    const writer = await this.writer();
    if (!writer) return BranchProvisionResult.Refused;
    if ((await this.defaultBranch(writer.client)) !== base)
      return BranchProvisionResult.Refused;
    if (!(await this.isOpenIssue(issue))) return BranchProvisionResult.Refused;
    if ((await this.readHead(writer.client, base)) !== expectedBase)
      return BranchProvisionResult.Refused;
    // If a concurrent provisioner wins, POST must fail; never PATCH, force,
    // delete or retry. The operator can reconcile the exact ref and rerun.
    if (writer.expiresAt <= this.now() + MinValidityMs)
      return BranchProvisionResult.Refused;
    const response = await writer.client.call(HttpMethod.Post, "/git/refs", {
      ref: RefPrefix + branch,
      sha: expectedBase,
    });
    return head(response, branch) === expectedBase
      ? BranchProvisionResult.Created
      : BranchProvisionResult.Refused;
  }

  private client(token: string): GitHubRestClient {
    return new GitHubRestClient({
      ...this.repository,
      token,
      request: this.request,
    });
  }

  private async defaultBranch(
    client: GitHubRestClient,
  ): Promise<string | null> {
    const value = await client.call(HttpMethod.Get, "");
    if (!object(value) || value.id !== this.repository.repositoryId)
      return null;
    const branch = value.default_branch;
    if (typeof branch !== "string") return null;
    if (branch.toLowerCase().startsWith(IssueBranchPrefix)) return null;
    if (!branch.split("/").every((segment) => BranchSegment.test(segment)))
      return null;
    return branch;
  }

  private async isOpenIssue(issue: number): Promise<boolean> {
    const value = await this.reader.call(HttpMethod.Get, `/issues/${issue}`);
    if (!object(value) || value.number !== issue) return false;
    if ("pull_request" in value) return false;
    return value.state === GitHubIssueState.Open;
  }

  private async readHead(
    client: GitHubRestClient,
    branch: string,
  ): Promise<string | null> {
    try {
      const value = await client.call(
        HttpMethod.Get,
        `/git/ref/heads/${branchPath(branch)}`,
      );
      const result = head(value, branch);
      if (!result) throw new Error("Invalid ref response");
      return result;
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        error.status === StatusCodes.NOT_FOUND
      )
        return null;
      throw error;
    }
  }

  private existing(actual: string, expected: string): BranchProvisionResult {
    return actual === expected
      ? BranchProvisionResult.AlreadyPresent
      : BranchProvisionResult.Refused;
  }

  private async writer(): Promise<Writer | null> {
    const credential = await this.issuer.issue(this.repository.repositoryId);
    if (!credential) return null;
    if (credential.repositoryId !== this.repository.repositoryId) return null;
    if (!credential.token.trim()) return null;
    const remaining = credential.expiresAt - this.now();
    if (!Number.isFinite(remaining) || remaining <= MinValidityMs) return null;
    if (remaining > MaxValidityMs) return null;
    return {
      client: this.client(credential.token),
      expiresAt: credential.expiresAt,
    };
  }
}
