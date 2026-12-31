import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import { PushDecisionReason } from "../adapters/github/push-authorization-policy.js";
import type { GitLeaseCommand } from "../adapters/local/git-lease-transport.js";
import {
  AgentPushResult,
  AgentPushSocketClient,
} from "../adapters/local/agent-push-socket-client.js";
import { GitPushBundleBuilder } from "../adapters/local/git-push-bundle-builder.js";
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import { SubmissionOutcome } from "../adapters/local/trusted-bundle-ingress.js";
import { HeldOutcome } from "../adapters/local/held-push-proposal-store.js";
import { BrokerFailure } from "../adapters/local/trusted-push-broker.js";
import {
  Ed25519RecordSigner,
  generateRecordKeys,
} from "../adapters/signature/record-signature.js";
import { TrustedBrokerRuntime } from "./trusted-broker-runtime.js";
import { TrustedBundlePushSocketServer } from "./trusted-bundle-push-socket-server.js";

const execute = promisify(execFile);
const Ref = "refs/heads/air/issue-12";
const Remote = "https://github.com/example/repo.git";
const RepoPath = "/repos/example/repo";
const ReadToken = "fixture-read";
const WriteToken = "fixture-write";
const AuthEnv = "AIR_GIT_AUTHORIZATION";
const Now = 1_800_000_000_000;
const Day = 24 * 60 * 60 * 1000;
const Keys = generateRecordKeys();
const OperatorKeys = generateRecordKeys();
const AppKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const AppKey = AppKeys.privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString();

class Fixture {
  readonly source: string;
  readonly remote: string;
  readonly bundle: string;
  readonly staging: string;
  readonly approvals: string;
  base = "";
  head = "";
  now = Now;
  minted = 0;
  pushes = 0;
  fetched = 0;
  expireOnFetch = false;

  constructor(readonly root: string) {
    this.source = join(root, "source");
    this.remote = join(root, "remote.git");
    this.bundle = join(root, "proposal.bundle");
    this.staging = join(root, "staging");
    this.approvals = join(root, "approvals");
  }

  async setup(path: string) {
    await mkdir(this.staging, { mode: 0o700 });
    await mkdir(this.approvals, { mode: 0o700 });
    await this.git(["init", this.source]);
    await this.git(["init", "--bare", this.remote]);
    await this.git([
      "-C",
      this.source,
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    await this.git(["-C", this.source, "config", "user.name", "Fixture"]);
    this.base = await this.commit("README.md", "base");
    const refspec = this.base + ":" + Ref;
    await this.git(["-C", this.source, "push", this.remote, refspec]);
    this.head = await this.commit(path, "change");
    const bundle = this.bundle;
    await this.git(["-C", this.source, "bundle", "create", bundle, "--all"]);
  }

  async git(args: string[]) {
    const { stdout } = await execute("git", args, {
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    return stdout.trim();
  }

  async commit(path: string, contents: string) {
    const file = join(this.source, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
    await this.git(["-C", this.source, "add", "--all"]);
    await this.git(["-C", this.source, "commit", "-m", contents]);
    return this.git(["-C", this.source, "rev-parse", "HEAD"]);
  }

  async remoteHead() {
    return this.git(["--git-dir", this.remote, "rev-parse", Ref]);
  }

  input() {
    return {
      bundlePath: this.bundle,
      proposal: {
        repositoryId: 42,
        issue: 12,
        ref: Ref,
        expectedHead: this.base,
        newHead: this.head,
      },
    };
  }

  async approve(proposal = this.input().proposal) {
    const signer = Ed25519RecordSigner.fromBase64(Keys.privateKey);
    const writer = new SignedPushApprovalStore({
      directory: this.approvals,
      repositoryId: 42,
      signer,
      verifier: signer.verifier,
      now: () => this.now,
    });
    await writer.approve(proposal, this.now + 60_000);
  }

  held() {
    return join(this.staging, "held", "12");
  }

  async outcome() {
    const text = await readFile(join(this.held(), "outcome.json"), "utf8");
    return JSON.parse(text) as { outcome: string; newHead: string };
  }

  readonly request: HttpRequest = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/app/installations/2/access_tokens") {
      assert.equal(init.method, "POST");
      assert.match(init.headers.Authorization, /^Bearer [^.]+\.[^.]+\.[^.]+$/);
      assert.deepEqual(JSON.parse(init.body ?? ""), {
        repository_ids: [42],
        permissions: { contents: "write" },
      });
      this.minted++;
      return this.response({
        token: WriteToken,
        expires_at: new Date(this.now + 3_600_000).toISOString(),
        repositories: [{ id: 42 }],
        permissions: { contents: "write", metadata: "read" },
      });
    }
    assert.equal(init.method, "GET");
    if (path === RepoPath) {
      assert.ok(
        ["Bearer " + ReadToken, "Bearer " + WriteToken].includes(
          init.headers.Authorization,
        ),
      );
      return this.response({ id: 42, full_name: "example/repo" });
    }
    assert.equal(init.headers.Authorization, "Bearer " + ReadToken);
    assert.equal(path, RepoPath + "/git/ref/heads/air%2Fissue-12");
    return this.response({
      ref: Ref,
      object: { type: "commit", sha: await this.remoteHead() },
    });
  };

  private response(body: unknown) {
    return { ok: true, status: 200, json: async () => body };
  }

  /** Real local Git; substitute only the trusted HTTPS transport in tests. */
  readonly run: GitLeaseCommand = async (args, options) => {
    const fetching = args.includes("fetch");
    const pushing = args.includes("push");
    if (fetching || pushing)
      this.checkNetwork(args, options.env, fetching ? ReadToken : WriteToken);
    if (fetching) this.fetched++;
    if (pushing) this.pushes++;
    if (fetching && this.expireOnFetch) this.now = Now + 60_000;
    const local = args
      .filter((arg) => !arg.startsWith("--config-env="))
      .map((arg) => {
        if (arg === "protocol.https.allow=always") {
          return "protocol.file.allow=always";
        }
        if (arg === Remote) return this.remote;
        return arg;
      });
    const { stdout } = await execute("git", local, options);
    return stdout;
  };

  private checkNetwork(
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    token: string,
  ) {
    assert.equal(
      env[AuthEnv],
      "Authorization: Basic " +
        Buffer.from("x-access-token:" + token).toString("base64"),
    );
    assert.ok(args.includes(Remote));
  }

  options() {
    return {
      owner: "example",
      repo: "repo",
      repositoryId: 42,
      readToken: ReadToken,
      quarantineRoot: this.staging,
      approvalDirectory: this.approvals,
      operatorPublicKey: OperatorKeys.publicKey,
      approverPublicKey: Keys.publicKey,
      appId: 1,
      installationId: 2,
      appPrivateKeyPem: AppKey,
    };
  }

  runtime() {
    return new TrustedBrokerRuntime(this.options(), {
      request: this.request,
      git: this.run,
      now: () => this.now,
    });
  }
}

async function withFixture(
  run: (fixture: Fixture) => Promise<void>,
  path = "src/safe.ts",
) {
  const root = await mkdtemp(join(tmpdir(), "air-broker-runtime-"));
  try {
    const fixture = new Fixture(root);
    await fixture.setup(path);
    await run(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function withProtectedFixture(run: (fixture: Fixture) => Promise<void>) {
  return withFixture(run, ".github/workflows/ci.yml");
}

describe("TrustedBrokerRuntime", () => {
  it("routes socket uploads through signed approval and quarantine", async () =>
    withFixture(async (f) => {
      const socketDirectory = join(f.root, "socket");
      const ingressDirectory = join(f.root, "ingress");
      await mkdir(socketDirectory, { mode: 0o700 });
      await mkdir(ingressDirectory, { mode: 0o700 });
      const server = new TrustedBundlePushSocketServer(
        { socketDirectory, ingressDirectory, repositoryId: 42 },
        f.runtime(),
      );
      const { proposal } = f.input();
      await f.git(["-C", f.source, "branch", "air/issue-12", f.head]);
      const bundle = await new GitPushBundleBuilder(f.source).build(proposal);
      const client = new AgentPushSocketClient(server.socketPath);
      await server.start();
      try {
        const held = await client.publish(proposal, bundle);
        assert.equal(held, AgentPushResult.Held);
        assert.equal(f.minted, 0);
        await f.approve();
        const published = await client.publish(proposal, bundle);
        assert.equal(published, AgentPushResult.Published);
        assert.equal(f.minted, 1);
        assert.equal(await f.remoteHead(), f.head);
        assert.deepEqual(await readdir(ingressDirectory), []);
        assert.deepEqual(await readdir(f.staging), ["held"]);
        assert.equal((await f.outcome()).outcome, HeldOutcome.Published);
      } finally {
        await server.stop();
      }
    }));

  it("rejects invalid privileged configuration before use", async () =>
    withFixture(async (f) => {
      const options = f.options();
      for (const invalid of [
        { repositoryId: 0 },
        { readToken: "" },
        { approvalDirectory: "relative" },
        { quarantineRoot: "relative" },
        { approverPublicKey: "invalid!" },
        { approverPublicKey: OperatorKeys.publicKey },
        { installationId: 0 },
        { appPrivateKeyPem: "" },
      ]) {
        const config = { ...options, ...invalid };
        assert.throws(() => new TrustedBrokerRuntime(config));
      }
    }));

  it("denies lite publication without a healthy checkpoint before minting", async () =>
    withFixture(async (f) => {
      const directory = join(f.root, "integrity");
      await mkdir(directory, { mode: 0o700 });
      await f.approve();
      const runtime = new TrustedBrokerRuntime(
        {
          ...f.options(),
          integrity: { file: join(directory, "checkpoint"), baseline: f.base },
        },
        { request: f.request, git: f.run },
      );
      assert.deepEqual(await runtime.publish(f.input()), {
        allowed: false,
        reason: BrokerFailure.EvidenceUnavailable,
      });
      assert.equal(f.minted, 0);
      assert.equal(f.pushes, 0);
    }));

  it("denies missing approval before fetch or token mint", async () =>
    withFixture(async (f) => {
      const decision = await f.runtime().publish(f.input());
      assert.deepEqual(decision, {
        allowed: false,
        reason: BrokerFailure.EvidenceUnavailable,
      });
      assert.equal(f.fetched, 0);
      assert.equal(f.minted, 0);
      assert.equal(f.pushes, 0);
      assert.equal(await f.remoteHead(), f.base);
    }));

  it("evaluates an approved descendant without a write credential", async () =>
    withFixture(async (f) => {
      await f.approve();
      const decision = await f.runtime().evaluate(f.input());
      assert.deepEqual(decision, { allowed: true });
      assert.equal(f.fetched, 1);
      assert.equal(f.minted, 0);
      assert.equal(f.pushes, 0);
      assert.equal(await f.remoteHead(), f.base);
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("publishes the approved commit with a scoped token", async () =>
    withFixture(async (f) => {
      await f.approve();
      const decision = await f.runtime().publish(f.input());
      assert.deepEqual(decision, { allowed: true });
      assert.equal(f.fetched, 1);
      assert.equal(f.minted, 1);
      assert.equal(f.pushes, 1);
      assert.equal(await f.remoteHead(), f.head);
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("rejects caller-supplied changed paths for a protected commit", async () =>
    withProtectedFixture(async (f) => {
      await f.approve();
      const input = f.input();
      const proposal = { ...input.proposal, changedPaths: ["src/safe.ts"] };
      const decision = await f.runtime().publish({ ...input, proposal });
      assert.deepEqual(decision, {
        allowed: false,
        reason: PushDecisionReason.ForbiddenPath,
      });
      assert.equal(f.minted, 0);
      assert.equal(f.pushes, 0);
      assert.equal(await f.remoteHead(), f.base);
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("rechecks approval expiry after quarantine validation", async () =>
    withFixture(async (f) => {
      await f.approve();
      f.expireOnFetch = true;
      const decision = await f.runtime().publish(f.input());
      assert.deepEqual(decision, {
        allowed: false,
        reason: BrokerFailure.EvidenceUnavailable,
      });
      assert.equal(f.fetched, 1);
      assert.equal(f.minted, 0);
      assert.equal(f.pushes, 0);
      assert.equal(await f.remoteHead(), f.base);
      assert.deepEqual(await readdir(f.staging), []);
    }));
});

describe("TrustedBrokerRuntime held proposals", () => {
  it("holds a valid unapproved commit without a write credential", async () =>
    withFixture(async (f) => {
      // Act
      const outcome = await f.runtime().submit(f.input());

      // Assert
      assert.equal(outcome, SubmissionOutcome.Held);
      assert.equal(f.fetched, 1);
      assert.equal(f.minted, 0);
      assert.equal(await f.remoteHead(), f.base);
      assert.deepEqual((await readdir(f.held())).sort(), [
        "outcome.json",
        "proposal.bundle",
        "proposal.json",
        "review.txt",
      ]);
      assert.equal((await f.outcome()).outcome, HeldOutcome.Held);
      const review = await readFile(join(f.held(), "review.txt"), "utf8");
      assert.match(review, new RegExp(`^commit ${f.head}$`, "m"));
      assert.match(review, /^== Stat ==\n src\/safe.ts \| 1 \+$/m);
      assert.match(review, /^\+change$/m);
    }));

  it("publishes the held commit once it is approved", async () =>
    withFixture(async (f) => {
      // Arrange
      const runtime = f.runtime();
      await runtime.submit(f.input());
      await runtime.scan();
      const before = f.minted;
      await f.approve();

      // Act
      await runtime.scan();

      // Assert
      assert.equal(before, 0);
      assert.equal(f.minted, 1);
      assert.equal(await f.remoteHead(), f.head);
      assert.equal((await f.outcome()).outcome, HeldOutcome.Published);
      assert.deepEqual((await readdir(f.held())).sort(), [
        "outcome.json",
        "proposal.json",
        "review.txt",
      ]);
    }));

  it("replaces the issue's held commit, so the old tuple can't publish", async () =>
    withFixture(async (f) => {
      // Arrange
      const runtime = f.runtime();
      const first = f.input();
      await runtime.submit(first);
      const second = await f.commit("src/next.ts", "next");
      await f.git([
        "-C",
        f.source,
        "bundle",
        "create",
        f.bundle + "2",
        "--all",
      ]);
      const replacement = {
        bundlePath: f.bundle + "2",
        proposal: { ...first.proposal, newHead: second },
      };

      // Act
      const outcome = await runtime.submit(replacement);
      await f.approve(first.proposal);
      await runtime.scan();

      // Assert
      assert.equal(outcome, SubmissionOutcome.Held);
      assert.equal(f.minted, 0);
      assert.equal(await f.remoteHead(), f.base);
      assert.equal((await f.outcome()).newHead, second);
      assert.equal((await f.outcome()).outcome, HeldOutcome.Held);
    }));

  it("expires a held commit after a day without publishing it", async () =>
    withFixture(async (f) => {
      // Arrange
      const runtime = f.runtime();
      await runtime.submit(f.input());
      f.now = Now + Day;
      await f.approve();

      // Act
      await runtime.scan();

      // Assert
      assert.equal(f.minted, 0);
      assert.equal(await f.remoteHead(), f.base);
      assert.equal((await f.outcome()).outcome, HeldOutcome.Expired);
    }));

  it("never holds a commit that changes a protected path", async () =>
    withProtectedFixture(async (f) => {
      // Act
      const outcome = await f.runtime().submit(f.input());

      // Assert
      assert.equal(outcome, SubmissionOutcome.Denied);
      assert.equal(f.minted, 0);
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("refuses to hold when the remote head moved", async () =>
    withFixture(async (f) => {
      // Arrange
      const input = f.input();
      const stale = { ...input.proposal, expectedHead: f.head };

      // Act
      const outcome = await f.runtime().submit({ ...input, proposal: stale });

      // Assert
      assert.equal(outcome, SubmissionOutcome.Denied);
      assert.equal(f.fetched, 0);
      assert.deepEqual(await readdir(f.staging), []);
    }));
});
