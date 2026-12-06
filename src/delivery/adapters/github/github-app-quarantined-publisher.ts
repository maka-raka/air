import { isAbsolute } from "node:path";
import {
  GitLeaseProtocol,
  GitLeaseTransport,
} from "../local/git-lease-transport.js";
import { QuarantinedCommitAncestryVerifier } from "../local/quarantined-commit-ancestry-verifier.js";
import type { QuarantinedPushPublicationPort } from "../local/quarantined-git-publisher.js";
import type { PushProposal } from "./push-authorization-policy.js";
import type {
  GitHubAppTokenIssuer,
  InstallationToken,
} from "./github-app-privileged-writer.js";
import { HttpMethod, object, type HttpRequest } from "./github-rest-client.js";

export type GitHubAppPublisherOptions = Readonly<{
  owner: string;
  repo: string;
  repositoryId: number;
  request?: HttpRequest;
  now?: () => number;
}>;

const Sha = /^[a-f0-9]{40}$/;
const Name = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const MinTokenValidityMs = 45_000;
const IdentityTimeoutMs = 15_000;

/** Trusted-only adapter: the agent cannot choose the remote or access the credential. */
export class GitHubAppQuarantinedPublisher implements QuarantinedPushPublicationPort {
  private readonly remote: string;
  private readonly identityUrl: string;
  private readonly fullName: string;
  private readonly repositoryId: number;
  private readonly request: HttpRequest;
  private readonly now: () => number;

  constructor(
    options: GitHubAppPublisherOptions,
    private readonly issuer: GitHubAppTokenIssuer,
    private readonly transport = new GitLeaseTransport(),
    private readonly ancestry = new QuarantinedCommitAncestryVerifier(),
  ) {
    if (!Name.test(options.owner) || !Name.test(options.repo))
      throw new Error("Invalid repository name");
    if (
      !Number.isSafeInteger(options.repositoryId) ||
      options.repositoryId <= 0
    )
      throw new Error("Invalid repository ID");
    this.repositoryId = options.repositoryId;
    this.fullName = `${options.owner}/${options.repo}`;
    this.remote = `https://github.com/${this.fullName}.git`;
    this.identityUrl = `https://api.github.com/repos/${this.fullName}`;
    this.request =
      options.request ??
      ((url, init) => fetch(url, { ...init, redirect: "error" }));
    this.now = options.now ?? Date.now;
  }

  async publish(
    quarantineRepository: string,
    proposal: PushProposal,
  ): Promise<boolean> {
    if (!this.validProposal(proposal) || !isAbsolute(quarantineRepository))
      return false;
    try {
      if (!(await this.transport.isBare(quarantineRepository))) return false;
      if (
        !(await this.ancestry.verify(
          quarantineRepository,
          proposal.expectedHead,
          proposal.newHead,
        ))
      )
        return false;
      const credential = await this.issuer.issue(this.repositoryId);
      if (!this.validCredential(credential)) return false;
      if (!(await this.matchesRepository(credential.token))) return false;
      if (!this.validCredential(credential)) return false;
      const authorization = `Authorization: Basic ${Buffer.from(`x-access-token:${credential.token}`).toString("base64")}`;
      return await this.transport.push(quarantineRepository, proposal, {
        remote: this.remote,
        protocol: GitLeaseProtocol.Https,
        authorization,
      });
    } catch {
      // Errors may contain server output. Do not log them or propagate secrets.
      // A failed/ambiguous push must be reconciled independently, never retried here.
      return false;
    }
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

  private validCredential(
    credential: InstallationToken | null,
  ): credential is InstallationToken {
    if (!credential || credential.repositoryId !== this.repositoryId)
      return false;
    if (!/^[A-Za-z0-9._-]+$/.test(credential.token)) return false;
    if (!Number.isFinite(credential.expiresAt)) return false;
    return credential.expiresAt > this.now() + MinTokenValidityMs;
  }

  private async matchesRepository(token: string): Promise<boolean> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IdentityTimeoutMs);
    try {
      const response = await this.request(this.identityUrl, {
        method: HttpMethod.Get,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: controller.signal,
      });
      if (!response.ok) return false;
      const repository: unknown = await response.json();
      if (!object(repository) || repository.id !== this.repositoryId)
        return false;
      if (typeof repository.full_name !== "string") return false;
      return repository.full_name.toLowerCase() === this.fullName.toLowerCase();
    } finally {
      clearTimeout(timeout);
    }
  }
}
