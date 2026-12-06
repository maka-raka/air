import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PushProposal } from "../github/push-authorization-policy.js";

const run = promisify(execFile);
const Git = { FastForward: " ", True: "true" } as const;
const TimeoutMs = 30_000;
const MaxBuffer = 128 * 1024;
const AuthorizationEnv = "AIR_GIT_AUTHORIZATION";

export const GitLeaseProtocol = { File: "file", Https: "https" } as const;
export type GitLeaseProtocol =
  (typeof GitLeaseProtocol)[keyof typeof GitLeaseProtocol];

export type GitLeaseTarget =
  | Readonly<{
      remote: string;
      protocol: typeof GitLeaseProtocol.File;
      authorization?: never;
    }>
  | Readonly<{
      remote: string;
      protocol: typeof GitLeaseProtocol.Https;
      authorization: string;
    }>;

export type GitLeaseCommand = (
  args: readonly string[],
  options: Readonly<{
    timeout: number;
    maxBuffer: number;
    env: NodeJS.ProcessEnv;
  }>,
) => Promise<string>;

/**
 * Native Git execution for an operator-owned bare quarantine. The caller
 * owns target validation, identity, credentials and ancestry verification.
 */
export class GitLeaseTransport {
  constructor(
    private readonly command: GitLeaseCommand = async (args, options) => {
      const { stdout } = await run("git", args, options);
      return stdout;
    },
  ) {}

  async isBare(repository: string): Promise<boolean> {
    const output = await this.git(repository, [
      "rev-parse",
      "--is-bare-repository",
    ]);
    return output.trim() === Git.True;
  }

  async push(
    repository: string,
    proposal: PushProposal,
    target: GitLeaseTarget,
  ): Promise<boolean> {
    const config = this.transportConfig(target);
    const stdout = await this.git(
      repository,
      [
        ...config,
        "push",
        "--porcelain",
        "--no-verify",
        "--no-follow-tags",
        "--no-signed",
        "--recurse-submodules=no",
        `--force-with-lease=${proposal.ref}:${proposal.expectedHead}`,
        "--",
        target.remote,
        `${proposal.newHead}:${proposal.ref}`,
      ],
      target.authorization,
    );
    const updates = stdout.split("\n").filter((line) => line.includes("\t"));
    if (updates.length !== 1) return false;
    const [flag, refspec] = updates[0].split("\t");
    return (
      flag === Git.FastForward &&
      refspec === `${proposal.newHead}:${proposal.ref}`
    );
  }

  private transportConfig(target: GitLeaseTarget): string[] {
    if (target.protocol === GitLeaseProtocol.File)
      return ["-c", "protocol.file.allow=always"];
    return [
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
      `http.${target.remote}.extraHeader=`,
      "-c",
      `http.${target.remote}.followRedirects=false`,
      "-c",
      `http.${target.remote}.sslVerify=true`,
      `--config-env=http.${target.remote}.extraHeader=${AuthorizationEnv}`,
    ];
  }

  private git(
    repository: string,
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
    return this.command(
      [
        "--git-dir",
        repository,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.allow=never",
        ...args,
      ],
      { timeout: TimeoutMs, maxBuffer: MaxBuffer, env },
    );
  }
}
