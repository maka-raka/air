import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  GitQuarantineSessionFactory,
  type QuarantineSession,
  type QuarantineSessionFactory,
} from "../local/git-quarantine-session-factory.js";
import type { GitLeaseCommand } from "../local/git-lease-transport.js";
import {
  GitHubRestClient,
  HttpMethod,
  object,
  type HttpRequest,
} from "./github-rest-client.js";
import type { PushProposal } from "./push-authorization-policy.js";

export type GitHubFreshSeedOptions = Readonly<{
  owner: string;
  repo: string;
  repositoryId: number;
  root: string;
  /** Trusted repository-scoped read credential; never supplied by an agent. */
  readToken: string;
  request?: HttpRequest;
}>;

const execute = promisify(execFile);
const Name = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const Sha = /^[a-f0-9]{40}$/;
const Token = /^[A-Za-z0-9._-]+$/;
const SeedRef = "refs/heads/air-seed";
const AuthorizationEnv = "AIR_GIT_AUTHORIZATION";
const Commit = "commit";
const PrivateDirectory = 0o700;
const AccessMask = 0o777;

const command: GitLeaseCommand = async (args, options) =>
  (await execute("git", args, options)).stdout;

/**
 * Creates a fresh, private bare seed from the configured GitHub repository
 * for each already-authorized quarantine request. No shared mutable mirror,
 * agent-selected remote, repository configuration or credential inheritance.
 */
export class GitHubFreshSeedSessionFactory implements QuarantineSessionFactory {
  private readonly client: GitHubRestClient;
  private readonly root: string;
  private readonly repositoryId: number;
  private readonly fullName: string;
  private readonly remote: string;
  private readonly authorization: string;

  constructor(
    options: GitHubFreshSeedOptions,
    private readonly run: GitLeaseCommand = command,
  ) {
    if (!Name.test(options.owner) || !Name.test(options.repo))
      throw new Error("Invalid seed repository name");
    if (
      !Number.isSafeInteger(options.repositoryId) ||
      options.repositoryId <= 0
    )
      throw new Error("Invalid seed repository ID");
    if (!isAbsolute(options.root))
      throw new Error("Seed root must be absolute");
    if (!Token.test(options.readToken)) throw new Error("Invalid read token");
    this.root = options.root;
    this.repositoryId = options.repositoryId;
    this.fullName = `${options.owner}/${options.repo}`;
    this.remote = `https://github.com/${this.fullName}.git`;
    this.authorization = `Authorization: Basic ${Buffer.from(`x-access-token:${options.readToken}`).toString("base64")}`;
    this.client = new GitHubRestClient({
      owner: options.owner,
      repo: options.repo,
      token: options.readToken,
      request:
        options.request ??
        ((url, init) => fetch(url, { ...init, redirect: "error" })),
    });
  }

  async open(
    bundlePath: string,
    input: PushProposal,
  ): Promise<QuarantineSession> {
    const proposal = Object.freeze({
      repositoryId: input.repositoryId,
      issue: input.issue,
      ref: input.ref,
      expectedHead: input.expectedHead,
      newHead: input.newHead,
      changedPaths: Object.freeze([]),
    });
    this.validate(proposal, bundlePath);
    await this.verifyRoot();
    await this.verifyRemote(proposal);
    const staging = await mkdtemp(join(this.root, "seed-"));
    const seed = join(staging, "seed.git");
    let session: QuarantineSession | undefined;
    try {
      await this.refresh(seed, proposal);
      await this.verifyRemote(proposal);
      session = await new GitQuarantineSessionFactory(
        this.root,
        seed,
        this.repositoryId,
      ).open(bundlePath, proposal);
      await rm(staging, { recursive: true, force: true });
      return session;
    } catch {
      await Promise.allSettled([
        session?.dispose(),
        rm(staging, { recursive: true, force: true }),
      ]);
      // Git errors can contain server output. Never relay them to the agent.
      throw new Error("Trusted seed or quarantine unavailable");
    }
  }

  private validate(proposal: PushProposal, bundlePath: string): void {
    if (proposal.repositoryId !== this.repositoryId)
      throw new Error("Wrong seed repository");
    if (!Number.isSafeInteger(proposal.issue) || proposal.issue <= 0)
      throw new Error("Invalid seed issue");
    if (proposal.ref !== `refs/heads/air/issue-${proposal.issue}`)
      throw new Error("Invalid seed ref");
    if (!Sha.test(proposal.expectedHead) || !Sha.test(proposal.newHead))
      throw new Error("Invalid seed SHA");
    if (proposal.expectedHead === proposal.newHead)
      throw new Error("Seed requires a new commit");
    if (!isAbsolute(bundlePath))
      throw new Error("Bundle path must be absolute");
  }

  private async verifyRoot(): Promise<void> {
    const root = await lstat(this.root);
    if (!root.isDirectory() || (root.mode & AccessMask) !== PrivateDirectory)
      throw new Error("Seed root is not private");
    if (process.getuid === undefined || root.uid !== process.getuid())
      throw new Error("Seed root is not owned");
  }

  private async verifyRemote(proposal: PushProposal): Promise<void> {
    const repository = await this.client.call(HttpMethod.Get, "");
    if (!object(repository) || repository.id !== this.repositoryId)
      throw new Error("Seed repository identity changed");
    if (typeof repository.full_name !== "string")
      throw new Error("Seed repository name unavailable");
    if (repository.full_name.toLowerCase() !== this.fullName.toLowerCase())
      throw new Error("Seed repository name changed");
    const branch = proposal.ref.slice("refs/heads/".length);
    const refData = await this.client.call(
      HttpMethod.Get,
      `/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    if (!object(refData) || !object(refData.object))
      throw new Error("Seed ref unavailable");
    if (refData.ref !== proposal.ref)
      throw new Error("Seed ref identity changed");
    if (refData.object.sha !== proposal.expectedHead)
      throw new Error("Seed HEAD changed");
    if (refData.object.type !== Commit)
      throw new Error("Seed ref must contain a commit");
  }

  private async refresh(seed: string, proposal: PushProposal): Promise<void> {
    await this.git(["init", "--bare", "--template=", seed]);
    await this.git(
      [
        "--git-dir",
        seed,
        "-c",
        "protocol.https.allow=always",
        "-c",
        "http.followRedirects=false",
        "-c",
        "http.sslVerify=true",
        "-c",
        "credential.helper=",
        "-c",
        "core.askPass=/bin/false",
        "-c",
        "http.extraHeader=",
        "-c",
        `http.${this.remote}.extraHeader=`,
        "-c",
        `http.${this.remote}.followRedirects=false`,
        "-c",
        `http.${this.remote}.sslVerify=true`,
        `--config-env=http.${this.remote}.extraHeader=${AuthorizationEnv}`,
        "-c",
        "fetch.fsckObjects=true",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--no-auto-maintenance",
        "--",
        this.remote,
        `${proposal.ref}:${SeedRef}`,
      ],
      this.authorization,
    );
    const head = await this.git([
      "--git-dir",
      seed,
      "rev-parse",
      "--verify",
      SeedRef,
    ]);
    if (head !== proposal.expectedHead) throw new Error("Fetched HEAD changed");
  }

  private async git(
    args: readonly string[],
    authorization?: string,
  ): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    if (authorization !== undefined) env[AuthorizationEnv] = authorization;
    const stdout = await this.run(
      ["-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args],
      { timeout: 30_000, maxBuffer: 128 * 1024, env },
    );
    return stdout.trim();
  }
}
