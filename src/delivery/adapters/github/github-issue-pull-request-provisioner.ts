import type { PullRequestTokenIssuer } from "./github-app-installation-token-issuer.js";
import { GitHubIssueState, GitHubPullRequestState } from "./github-protocol.js";
import {
  GitHubRestClient,
  HttpMethod,
  object,
  type HttpRequest,
} from "./github-rest-client.js";

export const PullRequestProvisionStatus = {
  Created: "created",
  AlreadyPresent: "already-present",
  Refused: "refused",
  Reconcile: "reconcile-required",
} as const;

export type PullRequestProvisionResult =
  | Readonly<{
      status:
        | typeof PullRequestProvisionStatus.Created
        | typeof PullRequestProvisionStatus.AlreadyPresent;
      number: number;
    }>
  | Readonly<{
      status:
        | typeof PullRequestProvisionStatus.Refused
        | typeof PullRequestProvisionStatus.Reconcile;
    }>;

export type PullRequestProvisionInput = Readonly<{
  issue: number;
  expectedHead: string;
  expectedBase: string;
}>;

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

type Snapshot = Readonly<{
  base: string;
  branch: string;
}>;

const Sha = /^[a-f0-9]{40}$/;
const BranchSegment = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const IssueBranchPrefix = "air/issue-";
const RefPrefix = "refs/heads/";
const CommitType = "commit";
const MinValidityMs = 30_000;
const MaxValidityMs = 3_660_000;
const Refused = { status: PullRequestProvisionStatus.Refused } as const;
const Reconcile = { status: PullRequestProvisionStatus.Reconcile } as const;

function branchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

function readHead(value: unknown, branch: string): string | null {
  if (!object(value) || value.ref !== RefPrefix + branch) return null;
  const commit = value.object;
  if (!object(commit) || commit.type !== CommitType) return null;
  if (typeof commit.sha !== "string" || !Sha.test(commit.sha)) return null;
  return commit.sha;
}

/** Trust only a dedicated scoped credential and explicit operator snapshots.
 * No ref mutation, arbitrary PR content, merge, update, or retry. */
export class GitHubIssuePullRequestProvisioner {
  private readonly request: HttpRequest;
  private readonly now: () => number;

  constructor(
    private readonly repository: Repository,
    private readonly issuer: PullRequestTokenIssuer,
    transport: Transport = {},
  ) {
    if (!Number.isSafeInteger(repository.repositoryId))
      throw new Error("Invalid repository ID");
    if (repository.repositoryId <= 0) throw new Error("Invalid repository ID");
    this.request =
      transport.request ??
      ((url, init) => fetch(url, { ...init, redirect: "error" }));
    this.now = transport.now ?? Date.now;
  }

  async provision(
    input: PullRequestProvisionInput,
  ): Promise<PullRequestProvisionResult> {
    const pinned = Object.freeze({ ...input });
    if (!Number.isSafeInteger(pinned.issue) || pinned.issue <= 0)
      return Refused;
    if (!Sha.test(pinned.expectedHead) || !Sha.test(pinned.expectedBase))
      return Refused;
    if (pinned.expectedHead === pinned.expectedBase) return Refused;
    try {
      return await this.create(pinned);
    } catch {
      // Read or issuance failed before a PR mutation. No upstream data escapes.
      return Refused;
    }
  }

  /**
   * Opens the issue's PR at the heads it reads now: the default branch and
   * `air/issue-<n>`. The checks of `provision` then pin those heads, as they
   * pin an operator's input.
   */
  async provisionCurrent(issue: number): Promise<PullRequestProvisionResult> {
    if (!Number.isSafeInteger(issue) || issue <= 0) return Refused;
    try {
      const writer = await this.writer();
      if (!writer) return Refused;
      const value = await writer.client.call(HttpMethod.Get, "");
      if (!object(value) || typeof value.default_branch !== "string")
        return Refused;
      const base = value.default_branch;
      if (!base.split("/").every((segment) => BranchSegment.test(segment)))
        return Refused;
      const expectedBase = await this.head(writer.client, base);
      const expectedHead = await this.head(
        writer.client,
        IssueBranchPrefix + issue,
      );
      if (!expectedBase || !expectedHead) return Refused;
      return this.provision({ issue, expectedHead, expectedBase });
    } catch {
      return Refused;
    }
  }

  private async create(
    input: PullRequestProvisionInput,
  ): Promise<PullRequestProvisionResult> {
    const writer = await this.writer();
    if (!writer) return Refused;
    const snapshot = await this.snapshot(writer.client, input);
    if (!snapshot) return Refused;
    const existing = await this.list(writer.client, snapshot.branch);
    if (!Array.isArray(existing) || existing.length > 1) return Refused;
    if (existing.length === 1) {
      const number = this.matches(existing[0], snapshot, input);
      return number === null
        ? Refused
        : { status: PullRequestProvisionStatus.AlreadyPresent, number };
    }
    if (!(await this.sameSnapshot(writer.client, input, snapshot)))
      return Refused;
    if (writer.expiresAt <= this.now() + MinValidityMs) return Refused;
    return this.postAndVerify(writer.client, input, snapshot);
  }

  private async snapshot(
    client: GitHubRestClient,
    input: PullRequestProvisionInput,
  ): Promise<Snapshot | null> {
    const value = await client.call(HttpMethod.Get, "");
    if (!object(value) || value.id !== this.repository.repositoryId)
      return null;
    const base = value.default_branch;
    if (typeof base !== "string") return null;
    if (base.toLowerCase().startsWith(IssueBranchPrefix)) return null;
    if (!base.split("/").every((segment) => BranchSegment.test(segment)))
      return null;
    const branch = IssueBranchPrefix + input.issue;
    if (!(await this.isOpenIssue(client, input.issue))) return null;
    if ((await this.head(client, base)) !== input.expectedBase) return null;
    if ((await this.head(client, branch)) !== input.expectedHead) return null;
    return { base, branch };
  }

  private async sameSnapshot(
    client: GitHubRestClient,
    input: PullRequestProvisionInput,
    expected: Snapshot,
  ): Promise<boolean> {
    const actual = await this.snapshot(client, input);
    return actual?.base === expected.base && actual.branch === expected.branch;
  }

  private async isOpenIssue(
    client: GitHubRestClient,
    issue: number,
  ): Promise<boolean> {
    const value = await client.call(HttpMethod.Get, `/issues/${issue}`);
    if (!object(value) || value.number !== issue) return false;
    if ("pull_request" in value) return false;
    return value.state === GitHubIssueState.Open;
  }

  private async head(
    client: GitHubRestClient,
    branch: string,
  ): Promise<string | null> {
    const value = await client.call(
      HttpMethod.Get,
      `/git/ref/heads/${branchPath(branch)}`,
    );
    return readHead(value, branch);
  }

  private list(client: GitHubRestClient, branch: string): Promise<unknown> {
    const query = new URLSearchParams({
      state: "all",
      head: `${this.repository.owner}:${branch}`,
      per_page: "2",
    });
    return client.call(HttpMethod.Get, `/pulls?${query}`);
  }

  private matches(
    value: unknown,
    snapshot: Snapshot,
    input: PullRequestProvisionInput,
  ): number | null {
    if (!object(value) || value.state !== GitHubPullRequestState.Open)
      return null;
    if (typeof value.number !== "number" || !Number.isSafeInteger(value.number))
      return null;
    if (value.number <= 0) return null;
    if (!this.refMatches(value.head, snapshot.branch, input.expectedHead))
      return null;
    if (!this.refMatches(value.base, snapshot.base, input.expectedBase))
      return null;
    return value.number;
  }

  private refMatches(value: unknown, ref: string, sha: string): boolean {
    if (!object(value) || value.ref !== ref) return false;
    if (value.sha !== sha || !object(value.repo)) return false;
    return value.repo.id === this.repository.repositoryId;
  }

  private async postAndVerify(
    client: GitHubRestClient,
    input: PullRequestProvisionInput,
    snapshot: Snapshot,
  ): Promise<PullRequestProvisionResult> {
    try {
      // GitHub accepts named refs, not conditional SHAs. If the result or
      // fresh evidence differs, a PR may exist: require operator reconciliation.
      const result = await client.call(HttpMethod.Post, "/pulls", {
        title: `AIR issue #${input.issue}`,
        body: `AIR-Issue: #${input.issue}\n\nCreated by the AIR trusted PR provisioner. Not approval to merge.`,
        head: snapshot.branch,
        base: snapshot.base,
      });
      const number = this.matches(result, snapshot, input);
      if (number === null) return Reconcile;
      const observed = await client.call(HttpMethod.Get, `/pulls/${number}`);
      if (this.matches(observed, snapshot, input) !== number) return Reconcile;
      if (!(await this.sameSnapshot(client, input, snapshot))) return Reconcile;
      const observedList = await this.list(client, snapshot.branch);
      if (!Array.isArray(observedList) || observedList.length !== 1)
        return Reconcile;
      if (this.matches(observedList[0], snapshot, input) !== number)
        return Reconcile;
      return { status: PullRequestProvisionStatus.Created, number };
    } catch {
      return Reconcile;
    }
  }

  private async writer(): Promise<Writer | null> {
    const credential = await this.issuer.issuePullRequest(
      this.repository.repositoryId,
    );
    if (!credential) return null;
    if (credential.repositoryId !== this.repository.repositoryId) return null;
    if (!credential.token.trim()) return null;
    const remaining = credential.expiresAt - this.now();
    if (!Number.isFinite(remaining) || remaining <= MinValidityMs) return null;
    if (remaining > MaxValidityMs) return null;
    return {
      client: new GitHubRestClient({
        ...this.repository,
        token: credential.token,
        request: this.request,
      }),
      expiresAt: credential.expiresAt,
    };
  }
}
