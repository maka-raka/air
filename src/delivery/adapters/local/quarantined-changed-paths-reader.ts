import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const Sha = /^[a-f0-9]{40}$/;
const GitBoolean = { False: "false" } as const;
const MaxOutputBytes = 128 * 1024;
const TimeoutMs = 15_000;
const MaxPaths = 299;
const MaxCommits = 128;
const MaxEdges = 256;

type CommitEdge = Readonly<{ parent: string; commit: string }>;

/**
 * Reads paths from a private, complete Git quarantine. Inspect every
 * newly reachable commit against every parent, not just the final tree.
 * Renames are represented as deletion and addition, checking both paths.
 */
export class QuarantinedChangedPathsReader {
  async read(
    quarantineRepository: string,
    expectedHead: string,
    proposedHead: string,
  ): Promise<readonly string[] | null> {
    if (!Sha.test(expectedHead) || !Sha.test(proposedHead)) return null;
    if (expectedHead === proposedHead) return null;
    const deadline = performance.now() + TimeoutMs;
    try {
      const shallow = await this.git(
        quarantineRepository,
        ["rev-parse", "--is-shallow-repository"],
        deadline,
      );
      if (shallow.toString("utf8").trim() !== GitBoolean.False) return null;
      const endpoint = await this.diff(
        quarantineRepository,
        { parent: expectedHead, commit: proposedHead },
        deadline,
      );
      // Retain the existing requirement for a non-empty final tree change.
      if (!endpoint || endpoint.length === 0) return null;
      const history = await this.git(
        quarantineRepository,
        [
          "rev-list",
          "--parents",
          `--max-count=${MaxCommits + 1}`,
          `${expectedHead}..${proposedHead}`,
          "--",
        ],
        deadline,
      );
      const edges = this.parseEdges(history);
      if (!edges) return null;
      const paths = new Set(endpoint);
      for (const edge of edges) {
        const changed = await this.diff(quarantineRepository, edge, deadline);
        if (!changed) return null;
        changed.forEach((path) => paths.add(path));
        if (paths.size > MaxPaths) return null;
      }
      return [...paths];
    } catch {
      return null;
    }
  }

  private parseEdges(output: Buffer): readonly CommitEdge[] | null {
    const lines = output.toString("utf8").split("\n");
    if (lines.pop() !== "") return null;
    if (lines.length === 0 || lines.length > MaxCommits) return null;
    const edges: CommitEdge[] = [];
    for (const line of lines) {
      const [commit, ...parents] = line.split(" ");
      if (!Sha.test(commit) || parents.some((parent) => !Sha.test(parent)))
        return null;
      // Newly reachable roots imply unrelated history: refuse rather than
      // silently treat a root as a commit with no changes.
      if (parents.length === 0) return null;
      edges.push(...parents.map((parent) => ({ parent, commit })));
      if (edges.length > MaxEdges) return null;
    }
    return edges;
  }

  private async diff(
    repository: string,
    edge: CommitEdge,
    deadline: number,
  ): Promise<readonly string[] | null> {
    const output = await this.git(
      repository,
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--ignore-submodules=none",
        "--name-only",
        "-z",
        edge.parent,
        edge.commit,
        "--",
      ],
      deadline,
    );
    if (output.length === 0) return [];
    const paths = output.toString("utf8").split("\0");
    if (paths.pop() !== "") return null;
    if (paths.length > MaxPaths) return null;
    if (paths.some((path) => !path || path.includes("\ufffd"))) return null;
    return paths;
  }

  private async git(
    repository: string,
    args: readonly string[],
    deadline: number,
  ): Promise<Buffer> {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("History validation timed out");
    const { stdout } = await execute(
      "git",
      ["--git-dir", repository, ...args],
      {
        encoding: "buffer",
        timeout: remaining,
        maxBuffer: MaxOutputBytes,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    return stdout;
  }
}
