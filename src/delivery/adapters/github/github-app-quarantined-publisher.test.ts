import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import {
  GitLeaseTransport,
  type GitLeaseCommand,
} from "../local/git-lease-transport.js";
import { QuarantinedCommitAncestryVerifier } from "../local/quarantined-commit-ancestry-verifier.js";
import { GitHubAppQuarantinedPublisher } from "./github-app-quarantined-publisher.js";
import type {
  InstallationToken,
  GitHubAppTokenIssuer,
} from "./github-app-privileged-writer.js";
import type { HttpRequest } from "./github-rest-client.js";
import type { PushProposal } from "./push-authorization-policy.js";

const Now = 1_800_000_000_000;
const RepoId = 42;
const Token = "fixture-installation-token";
const Quarantine = "/trusted/quarantine.git";
const Remote = "https://github.com/example/project.git";
const Proposal: PushProposal = {
  repositoryId: RepoId,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
  changedPaths: [],
};

class Issuer implements GitHubAppTokenIssuer {
  calls: number[] = [];
  credential: InstallationToken | null = {
    token: Token,
    repositoryId: RepoId,
    expiresAt: Now + 120_000,
  };
  async issue(repositoryId: number) {
    this.calls.push(repositoryId);
    return this.credential;
  }
}

class Ancestry extends QuarantinedCommitAncestryVerifier {
  valid = true;
  override async verify() {
    return this.valid;
  }
}

class GitFixture {
  calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  bare = true;
  output = ` \t${Proposal.newHead}:${Proposal.ref}\tupdated\nDone\n`;
  fails = false;

  readonly command: GitLeaseCommand = async (args, options) => {
    this.calls.push({ args, env: options.env });
    if (args.includes("rev-parse")) return this.bare ? "true\n" : "false\n";
    if (this.fails) throw new Error("transport failure");
    return this.output;
  };
}

class RepositoryFixture {
  calls: Array<{ url: string; init: Parameters<HttpRequest>[1] }> = [];
  body: unknown = { id: RepoId, full_name: "example/project" };
  ok = true;
  timestamp = Now;
  advance = 0;

  readonly request: HttpRequest = async (url, init) => {
    this.calls.push({ url, init });
    this.timestamp += this.advance;
    return {
      ok: this.ok,
      status: this.ok ? 200 : 404,
      json: async () => this.body,
    };
  };
}

function setup() {
  const issuer = new Issuer();
  const ancestry = new Ancestry();
  const git = new GitFixture();
  const repository = new RepositoryFixture();
  const publisher = new GitHubAppQuarantinedPublisher(
    {
      owner: "example",
      repo: "project",
      repositoryId: RepoId,
      request: repository.request,
      now: () => repository.timestamp,
    },
    issuer,
    new GitLeaseTransport(git.command),
    ancestry,
  );
  return { issuer, ancestry, git, repository, publisher };
}

describe("GitHubAppQuarantinedPublisher", () => {
  it("uses scoped token for identity check and exact native Git lease", async () => {
    const { issuer, git, repository, publisher } = setup();

    assert.equal(await publisher.publish(Quarantine, Proposal), true);

    assert.deepEqual(issuer.calls, [RepoId]);
    assert.equal(
      repository.calls[0].url,
      "https://api.github.com/repos/example/project",
    );
    assert.equal(
      repository.calls[0].init.headers.Authorization,
      `Bearer ${Token}`,
    );
    assert.equal(git.calls.length, 2);
    const push = git.calls[1];
    assert.ok(
      push.args.includes(
        `--force-with-lease=${Proposal.ref}:${Proposal.expectedHead}`,
      ),
    );
    assert.deepEqual(push.args.slice(-3), [
      "--",
      Remote,
      `${Proposal.newHead}:${Proposal.ref}`,
    ]);
    assert.ok(push.args.includes("http.followRedirects=false"));
    assert.ok(push.args.includes("http.sslVerify=true"));
    assert.ok(push.args.includes("credential.helper="));
    assert.ok(push.args.includes("protocol.allow=never"));
    assert.ok(push.args.includes("protocol.https.allow=always"));
    assert.ok(
      push.args.includes(
        `--config-env=http.${Remote}.extraHeader=AIR_GIT_AUTHORIZATION`,
      ),
    );
    const header = `Authorization: Basic ${Buffer.from(`x-access-token:${Token}`).toString("base64")}`;
    assert.equal(push.env.AIR_GIT_AUTHORIZATION, header);
    assert.equal(git.calls[0].env.AIR_GIT_AUTHORIZATION, undefined);
    assert.equal(
      push.args.some((arg) => arg.includes(Token) || arg.includes(header)),
      false,
    );
    assert.equal(push.env.GH_TOKEN, undefined);
    assert.equal(push.env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(push.env.GIT_TERMINAL_PROMPT, "0");
  });

  it("rejects a wrong repository, invalid ref, or invalid SHA before any I/O", async () => {
    for (const proposal of [
      { ...Proposal, repositoryId: 43 },
      { ...Proposal, ref: "refs/heads/main" },
      { ...Proposal, ref: "refs/heads/air/issue-13" },
      { ...Proposal, newHead: "invalid" },
      { ...Proposal, newHead: Proposal.expectedHead },
    ]) {
      const { issuer, git, repository, publisher } = setup();
      assert.equal(await publisher.publish(Quarantine, proposal), false);
      assert.deepEqual(issuer.calls, []);
      assert.deepEqual(git.calls, []);
      assert.deepEqual(repository.calls, []);
    }
  });

  it("checks quarantine bare status and ancestry before minting", async () => {
    const { issuer, ancestry, git, publisher } = setup();
    ancestry.valid = false;
    assert.equal(await publisher.publish(Quarantine, Proposal), false);
    assert.deepEqual(issuer.calls, []);
    git.bare = false;
    assert.equal(await publisher.publish(Quarantine, Proposal), false);
    assert.deepEqual(issuer.calls, []);
  });

  it("does not push if token is missing, wrongly scoped, invalid or expired", async () => {
    for (const credential of [
      null,
      { repositoryId: 43, token: Token, expiresAt: Now + 120_000 },
      {
        repositoryId: RepoId,
        token: "invalid\r\nheader",
        expiresAt: Now + 120_000,
      },
      { repositoryId: RepoId, token: Token, expiresAt: Now + 40_000 },
    ]) {
      const { issuer, git, repository, publisher } = setup();
      issuer.credential = credential;
      assert.equal(await publisher.publish(Quarantine, Proposal), false);
      assert.equal(git.calls.length, 1);
      assert.deepEqual(repository.calls, []);
    }
  });

  it("denies repo ID or name substitution", async () => {
    for (const body of [
      { id: 43, full_name: "example/project" },
      { id: RepoId, full_name: "example/other" },
      { id: RepoId },
    ]) {
      const { git, repository, publisher } = setup();
      repository.body = body;
      assert.equal(await publisher.publish(Quarantine, Proposal), false);
      assert.equal(git.calls.length, 1);
    }
  });

  it("fails closed if identity is unavailable or token expires during lookup", async () => {
    const { git, repository, publisher } = setup();
    repository.ok = false;
    assert.equal(await publisher.publish(Quarantine, Proposal), false);
    repository.ok = true;
    repository.advance = 90_000;
    assert.equal(await publisher.publish(Quarantine, Proposal), false);
    assert.equal(git.calls.length, 2);
  });

  it("rejects non-update, force-update and unexpected ref reports", async () => {
    for (const output of [
      `=\t${Proposal.newHead}:${Proposal.ref}\tup to date\n`,
      `+\t${Proposal.newHead}:${Proposal.ref}\tforced update\n`,
      ` \t${Proposal.newHead}:refs/heads/main\tupdated\n`,
    ]) {
      const { git, publisher } = setup();
      git.output = output;
      assert.equal(await publisher.publish(Quarantine, Proposal), false);
    }
  });

  it("does not retry an ambiguous transport error", async () => {
    const { git, publisher } = setup();
    git.fails = true;
    assert.equal(await publisher.publish(Quarantine, Proposal), false);
    assert.equal(git.calls.length, 2);
  });
});

it("real Git scopes the ephemeral header to the intended repository URL", async () => {
  const execute = promisify(execFile);
  const header = "Authorization: Basic fixture-only";
  const args = [
    `--config-env=http.${Remote}.extraHeader=AIR_GIT_AUTHORIZATION`,
    "config",
    "--get-urlmatch",
    "http.extraHeader",
  ];
  const options = {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      AIR_GIT_AUTHORIZATION: header,
    },
    timeout: 5000,
  };
  const { stdout } = await execute(
    "git",
    [...args, `${Remote}/info/refs`],
    options,
  );
  assert.equal(stdout.trim(), header);
  await assert.rejects(
    execute(
      "git",
      [...args, "https://github.com/example/other.git/info/refs"],
      options,
    ),
  );
  await assert.rejects(
    execute(
      "git",
      [...args, "https://example.invalid/example/project.git/info/refs"],
      options,
    ),
  );
});
