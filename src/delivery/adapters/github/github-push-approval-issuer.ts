import type { PushRequest } from "./trusted-push-broker.js";
import { GitHubRestClient, HttpMethod, object } from "./github-rest-client.js";
import { GitHubIssueState } from "./github-protocol.js";
import {
  GitHubRepositoryHttpAdapter,
  RepositoryPermission,
} from "./repository-http-adapter.js";
import { GitHubUserHttpAdapter } from "./user-http-adapter.js";

export interface PushApprovalWriter {
  approve(request: PushRequest, expiresAt: number): Promise<void>;
}

export type PushApprovalIdentity = Readonly<{
  repositoryId: number;
  operatorId: number;
  agentId: number;
}>;

const Sha = /^[a-f0-9]{40}$/;
const LifetimeMs = 5 * 60_000;
const WritePermissions: readonly string[] = [
  RepositoryPermission.Admin,
  RepositoryPermission.Write,
];

/**
 * Operator-only issuance, not an agent endpoint. A human must review the exact
 * proposed commit before invoking it. The broker independently validates the
 * quarantined objects and rechecks authorization and the remote lease.
 */
export class GitHubPushApprovalIssuer {
  constructor(
    private readonly github: GitHubRestClient,
    private readonly users: GitHubUserHttpAdapter,
    private readonly repositories: GitHubRepositoryHttpAdapter,
    private readonly writer: PushApprovalWriter,
    private readonly identity: PushApprovalIdentity,
    private readonly now: () => number = Date.now,
  ) {
    for (const id of Object.values(identity)) {
      if (!Number.isSafeInteger(id) || id <= 0)
        throw new Error("Invalid approval identity");
    }
    if (identity.operatorId === identity.agentId)
      throw new Error("Operator and agent must be distinct");
    this.identity = { ...identity };
  }

  async issue(input: PushRequest): Promise<void> {
    const request = {
      repositoryId: input.repositoryId,
      issue: input.issue,
      ref: input.ref,
      expectedHead: input.expectedHead,
      newHead: input.newHead,
    };
    this.validate(request);
    await this.verifyRepository();
    await this.verifyOperator();
    await this.verifyIssue(request.issue);
    await this.verifyHead(request);
    await this.verifyRepository();
    await this.verifyOperator();
    await this.verifyHead(request);
    await this.writer.approve(request, this.now() + LifetimeMs);
  }

  private validate(request: PushRequest): void {
    if (request.repositoryId !== this.identity.repositoryId)
      throw new Error("Wrong approval repository");
    if (!Number.isSafeInteger(request.issue) || request.issue <= 0)
      throw new Error("Invalid approval issue");
    if (request.ref !== `refs/heads/air/issue-${request.issue}`)
      throw new Error("Invalid approval ref");
    if (!Sha.test(request.expectedHead) || !Sha.test(request.newHead))
      throw new Error("Approval requires full commit SHAs");
    if (request.expectedHead === request.newHead)
      throw new Error("Approval requires a new commit");
  }

  private async verifyRepository(): Promise<void> {
    const repository = await this.repositories.identity();
    if (repository.id !== this.identity.repositoryId)
      throw new Error("Approval repository identity changed");
  }

  private async verifyOperator(): Promise<void> {
    const viewer = await this.users.viewer();
    if (viewer.id !== this.identity.operatorId)
      throw new Error("Approval token must belong to the operator");
    const access = await this.repositories.permission(viewer.login);
    if (access.userId !== viewer.id)
      throw new Error("Approval operator identity changed");
    if (!WritePermissions.includes(access.permission))
      throw new Error("Approval operator lacks repository write access");
  }

  private async verifyIssue(issue: number): Promise<void> {
    const data = await this.github.call(HttpMethod.Get, `/issues/${issue}`);
    if (!object(data) || data.number !== issue)
      throw new Error("Approval issue identity unavailable");
    if (data.state !== GitHubIssueState.Open || "pull_request" in data)
      throw new Error("Approval requires an open issue");
  }

  private async verifyHead(request: PushRequest): Promise<void> {
    const branch = request.ref.slice("refs/heads/".length);
    const data = await this.github.call(
      HttpMethod.Get,
      `/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    if (!object(data) || !object(data.object))
      throw new Error("Approval ref unavailable");
    if (data.ref !== request.ref || data.object.sha !== request.expectedHead)
      throw new Error("Approval ref or expected HEAD changed");
  }
}
