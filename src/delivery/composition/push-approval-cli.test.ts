import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import {
  Ed25519RecordVerifier,
  generateRecordKeys,
} from "../adapters/signature/record-signature.js";
import {
  composePushApproval,
  parsePushApprovalArgs,
  readPushApprovalConfig,
} from "./push-approval-cli.js";

const Now = 1_800_000_000_000;
const Old = "a".repeat(40);
const New = "b".repeat(40);
const Ref = "refs/heads/air/issue-12";
const Args = ["12", Old, New, "--confirm-reviewed"] as const;
const Proposal = parsePushApprovalArgs(Args, 42);

class Remote {
  repositoryIds = [42, 42];
  viewers = [7, 7];
  permission = "write";
  permissionUserId = 7;
  issue: Record<string, unknown> = { number: 12, state: "open" };
  head = Old;
  ref = Ref;
  fail = false;
  onRead = () => {};

  readonly request: HttpRequest = async (url, init) => {
    assert.equal(init.method, "GET");
    if (this.fail) throw new Error("offline");
    this.onRead();
    const path = new URL(url).pathname;
    const body = this.payload(path);
    return { ok: true, status: 200, json: async () => body };
  };

  private payload(path: string): unknown {
    const base = "/repos/example/project";
    if (path === "/user")
      return { id: this.viewers.shift(), login: "operator" };
    if (path === base)
      return { id: this.repositoryIds.shift(), full_name: "example/project" };
    if (path === base + "/collaborators/operator/permission")
      return {
        permission: this.permission,
        user: { id: this.permissionUserId },
      };
    if (path === base + "/issues/12") return this.issue;
    if (path === base + "/git/ref/heads/air%2Fissue-12")
      return { ref: this.ref, object: { sha: this.head } };
    throw new Error("Unexpected endpoint");
  }
}

class Fixture {
  readonly keys = generateRecordKeys();
  readonly remote = new Remote();
  readonly config;
  readonly reader: SignedPushApprovalStore;
  now = Now;

  constructor(readonly directory: string) {
    this.config = readPushApprovalConfig({
      AIR_REPOSITORY: "example/project",
      AIR_GITHUB_TOKEN: "operator-fixture",
      AIR_PUSH_REPOSITORY_ID: "42",
      AIR_PUSH_OPERATOR_ID: "7",
      AIR_PUSH_AGENT_ID: "8",
      AIR_PUSH_APPROVAL_DIR: directory,
      AIR_PUSH_APPROVER_SIGNING_KEY: this.keys.privateKey,
      AIR_PUSH_APPROVER_PUBLIC_KEY: this.keys.publicKey,
    });
    this.reader = new SignedPushApprovalStore({
      directory,
      repositoryId: 42,
      verifier: Ed25519RecordVerifier.fromBase64(this.keys.publicKey),
      now: () => this.now,
    });
  }

  issuer() {
    return composePushApproval(
      this.config,
      this.remote.request,
      () => this.now,
    );
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "air-operator-approval-"));
  try {
    await run(new Fixture(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("parsePushApprovalArgs", () => {
  it("requires explicit confirmation of the reviewed commit", () => {
    assert.deepEqual(Proposal, {
      repositoryId: 42,
      issue: 12,
      ref: Ref,
      expectedHead: Old,
      newHead: New,
    });
    for (const args of [
      ["12", Old, New],
      ["12", Old, New, "--yes"],
      ["0", Old, New, "--confirm-reviewed"],
      ["12", "abcd", New, "--confirm-reviewed"],
      ["12", Old, Old, "--confirm-reviewed"],
      [...Args, "extra"],
    ])
      assert.throws(() => parsePushApprovalArgs(args, 42));
  });
});

describe("operator push approval issuance", () => {
  it("writes an exact signed approval with a five-minute lifetime", async () =>
    withFixture(async (f) => {
      await f.issuer().issue(Proposal);
      assert.deepEqual(await f.reader.approved(Proposal), {
        repositoryId: 42,
        issue: 12,
        ref: Ref,
        expectedHead: Old,
        approvedCommit: New,
      });
      assert.equal(
        await f.reader.approved({ ...Proposal, newHead: Old }),
        null,
      );
      f.now += 5 * 60_000;
      assert.equal(await f.reader.approved(Proposal), null);
    }));

  it("rejects wrong operator identity or access", async () => {
    const changes = [
      (remote: Remote) => (remote.viewers = [8, 8]),
      (remote: Remote) => (remote.viewers = [7, 8]),
      (remote: Remote) => (remote.permissionUserId = 8),
      (remote: Remote) => (remote.permission = "read"),
    ];
    for (const change of changes)
      await withFixture(async (f) => {
        change(f.remote);
        await assert.rejects(f.issuer().issue(Proposal));
        assert.deepEqual(await readdir(f.directory), []);
      });
  });

  it("rejects wrong repository, issue or head", async () => {
    const changes = [
      (remote: Remote) => (remote.repositoryIds = [43, 43]),
      (remote: Remote) => (remote.repositoryIds = [42, 43]),
      (remote: Remote) => (remote.issue = { number: 12, state: "closed" }),
      (remote: Remote) =>
        (remote.issue = { ...remote.issue, pull_request: {} }),
      (remote: Remote) => (remote.issue = { ...remote.issue, number: 13 }),
      (remote: Remote) => (remote.head = New),
      (remote: Remote) => (remote.ref = "refs/heads/air/issue-13"),
    ];
    for (const change of changes)
      await withFixture(async (f) => {
        change(f.remote);
        await assert.rejects(f.issuer().issue(Proposal));
        assert.deepEqual(await readdir(f.directory), []);
      });
  });

  it("denies transport failure or invalid input", async () =>
    withFixture(async (f) => {
      const issuer = f.issuer();
      await assert.rejects(
        issuer.issue({ ...Proposal, ref: "refs/heads/main" }),
        /Invalid approval ref/,
      );
      f.remote.fail = true;
      await assert.rejects(issuer.issue(Proposal));
      assert.deepEqual(await readdir(f.directory), []);
    }));

  it("refuses shared identities and wrong keys", async () =>
    withFixture(async (f) => {
      assert.throws(
        () =>
          composePushApproval({
            ...f.config,
            identity: { ...f.config.identity, agentId: 7 },
          }),
        /must be distinct/,
      );
      assert.throws(
        () =>
          composePushApproval({
            ...f.config,
            publicKey: generateRecordKeys().publicKey,
          }),
        /does not match/,
      );
      assert.deepEqual(await readdir(f.directory), []);
    }));

  it("signs an immutable proposal snapshot", async () =>
    withFixture(async (f) => {
      const proposal = { ...Proposal };
      const changed = "c".repeat(40);
      f.remote.onRead = () => {
        proposal.newHead = changed;
      };
      await f.issuer().issue(proposal);
      assert.equal((await f.reader.approved(Proposal))?.approvedCommit, New);
      assert.equal(await f.reader.approved(proposal), null);
    }));
});
