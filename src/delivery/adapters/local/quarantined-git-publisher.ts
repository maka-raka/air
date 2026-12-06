import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { PushProposal } from "../github/push-authorization-policy.js";
import { QuarantinedCommitAncestryVerifier } from "./quarantined-commit-ancestry-verifier.js";

const run = promisify(execFile);
const Sha = /^[a-f0-9]{40}$/;
const Git = { FastForward: " ", True: "true" } as const;
const TimeoutMs = 30_000;
const MaxBuffer = 128 * 1024;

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
      if (!(await this.isBare(quarantineRepository))) return false;
      if (!(await this.isBare(this.remote))) return false;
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

      const stdout = await this.git(quarantineRepository, [
        "push",
        "--porcelain",
        "--no-verify",
        "--no-follow-tags",
        "--no-signed",
        "--recurse-submodules=no",
        `--force-with-lease=${proposal.ref}:${proposal.expectedHead}`,
        "--",
        this.remote,
        `${proposal.newHead}:${proposal.ref}`,
      ]);
      // Git can report a successful no-op even with a stale lease if the
      // remote already contains newHead. Accept only an actual fast-forward.
      return this.didUpdate(stdout, proposal);
    } catch {
      return false;
    }
  }

  private async isBare(repository: string): Promise<boolean> {
    const output = await this.git(repository, [
      "rev-parse",
      "--is-bare-repository",
    ]);
    return output.trim() === Git.True;
  }

  private didUpdate(stdout: string, proposal: PushProposal): boolean {
    const updates = stdout.split("\n").filter((line) => line.includes("\t"));
    if (updates.length !== 1) return false;
    const [flag, refspec] = updates[0].split("\t");
    return (
      flag === Git.FastForward &&
      refspec === `${proposal.newHead}:${proposal.ref}`
    );
  }

  private async git(
    repository: string,
    args: readonly string[],
  ): Promise<string> {
    const { stdout } = await run(
      "git",
      [
        "--git-dir",
        repository,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ],
      {
        timeout: TimeoutMs,
        maxBuffer: MaxBuffer,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    return stdout;
  }
}
