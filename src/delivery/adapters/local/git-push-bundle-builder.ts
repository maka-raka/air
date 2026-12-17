import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PushRequest } from "../github/trusted-push-broker.js";
import { PushBundleProtocol } from "./push-bundle-protocol.js";

const execute = promisify(execFile);
const Sha = /^[a-f0-9]{40}$/;
const Header = "# v2 git bundle";
const MaxHeaderBytes = 64 * 1024;

export interface PushBundleBuilder {
  build(proposal: PushRequest): Promise<Buffer>;
}

/** Agent-side only: prepare the exact approved candidate, never publish it. */
export class GitPushBundleBuilder implements PushBundleBuilder {
  constructor(private readonly checkout: string) {}

  async build(input: PushRequest): Promise<Buffer> {
    const proposal = Object.freeze({ ...input });
    if (!this.valid(proposal)) throw new Error("Invalid push proposal");
    try {
      const actual = await this.git(
        ["rev-parse", "--verify", `${proposal.ref}^{commit}`],
        MaxHeaderBytes,
      );
      if (actual.toString("utf8").trim() !== proposal.newHead)
        throw new Error("Issue branch is not the approved commit");
      await this.git(
        [
          "merge-base",
          "--is-ancestor",
          proposal.expectedHead,
          proposal.newHead,
        ],
        MaxHeaderBytes,
      );
      const bundle = await this.git(
        [
          "bundle",
          "create",
          "--version=2",
          "-",
          proposal.ref,
          "^" + proposal.expectedHead,
        ],
        PushBundleProtocol.MaxBundleBytes,
      );
      if (!this.advertises(bundle, proposal))
        throw new Error("Bundle does not contain the approved ref");
      return bundle;
    } catch {
      // No Git output, potentially sensitive paths or secrets in CLI errors.
      throw new Error("Unable to prepare the exact bounded push bundle");
    }
  }

  private valid(proposal: PushRequest): boolean {
    const repositoryId = proposal.repositoryId;
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) return false;
    if (!Number.isSafeInteger(proposal.issue) || proposal.issue <= 0)
      return false;
    if (proposal.ref !== `refs/heads/air/issue-${proposal.issue}`) return false;
    if (!Sha.test(proposal.expectedHead) || !Sha.test(proposal.newHead))
      return false;
    return proposal.expectedHead !== proposal.newHead;
  }

  private advertises(bundle: Buffer, proposal: PushRequest): boolean {
    if (bundle.length > PushBundleProtocol.MaxBundleBytes) return false;
    const end = bundle.indexOf("\n\n");
    if (end < 0 || end > MaxHeaderBytes) return false;
    const text = bundle.subarray(0, end).toString("utf8");
    const [header, ...lines] = text.split("\n");
    if (header !== Header) return false;
    const refs = lines.filter((line) => !line.startsWith("-"));
    const expected = `${proposal.newHead} ${proposal.ref}`;
    return refs.length === 1 && refs[0] === expected;
  }

  private async git(
    args: readonly string[],
    maxBuffer: number,
  ): Promise<Buffer> {
    const { stdout } = await execute(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args],
      {
        cwd: this.checkout,
        encoding: "buffer",
        timeout: 30_000,
        maxBuffer,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    return stdout;
  }
}
