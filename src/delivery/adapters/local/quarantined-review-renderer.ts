import { spawn } from "node:child_process";

const Sha = /^[a-f0-9]{40}$/;
const TimeoutMs = 15_000;
const MaxCommits = 128;
/** ADR-0019 §3: the review is bounded and says so when cut. */
export const MaxReviewBytes = 2 * 1024 * 1024;
const Truncated = "\n[AIR: review truncated at 2 MiB; use --export]\n";
const Success = 0;
const Terminate = "SIGTERM";
const Diff = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--ignore-submodules=none",
] as const;

/** The broker's view of a held commit for the operator's review. */
export interface QuarantineReviewPort {
  render(
    repository: string,
    expectedHead: string,
    newHead: string,
  ): Promise<string>;
}

/**
 * Renders the commits, the stat and the full patch from the validated
 * quarantine, where the base objects exist. Every byte is agent-authored:
 * the reader escapes it before printing. Git runs with no configuration,
 * no external diff or textconv, and no colour.
 */
export class QuarantinedReviewRenderer implements QuarantineReviewPort {
  async render(
    repository: string,
    expectedHead: string,
    newHead: string,
  ): Promise<string> {
    if (!Sha.test(expectedHead) || !Sha.test(newHead))
      throw new Error("Review requires full commit SHAs");
    const range = `${expectedHead}..${newHead}`;
    const sections = [
      [
        "Commits",
        [
          "log",
          "--no-color",
          `--max-count=${MaxCommits}`,
          "--format=commit %H%nAuthor: %an <%ae>%nCommitter: %cn <%ce>%n%n%B",
          range,
          "--",
        ],
      ],
      ["Stat", ["diff", ...Diff, "--stat=200", expectedHead, newHead, "--"]],
      ["Patch", ["diff", ...Diff, expectedHead, newHead, "--"]],
    ] as const;
    let review = "";
    for (const [title, args] of sections) {
      const remaining = MaxReviewBytes - Buffer.byteLength(review);
      const output = await this.git(repository, args, remaining);
      review += `== ${title} ==\n${output.text}\n`;
      if (output.truncated) return review + Truncated;
    }
    return review;
  }

  private git(
    repository: string,
    args: readonly string[],
    limit: number,
  ): Promise<Readonly<{ text: string; truncated: boolean }>> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["--git-dir", repository, ...args], {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
        },
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      const timer = setTimeout(() => child.kill(Terminate), TimeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        if (truncated) return;
        const room = limit - bytes;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, Math.max(room, 0)));
          truncated = true;
          child.kill(Terminate);
          return;
        }
        bytes += chunk.length;
        chunks.push(chunk);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        const text = Buffer.concat(chunks).toString("utf8");
        if (truncated) return resolve({ text, truncated });
        if (code !== Success) return reject(new Error("Review render failed"));
        resolve({ text, truncated });
      });
    });
  }
}
