import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  GitHubRestClient,
  type HttpRequest,
} from "../github/github-rest-client.js";
import { GitHubQuarantinePushEvidenceProvider } from "../github/github-quarantine-push-evidence-provider.js";
import type { PushRequest } from "../github/trusted-push-broker.js";
import {
  Ed25519RecordSigner,
  Ed25519RecordVerifier,
  generateRecordKeys,
  SignatureDomain,
} from "../signature/record-signature.js";
import { SignedPushApprovalStore } from "./signed-push-approval-store.js";

const Now = 1_800_000_000_000;
const Proposal: PushRequest = {
  repositoryId: 42,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
};
const Binding = {
  repositoryId: Proposal.repositoryId,
  issue: Proposal.issue,
  ref: Proposal.ref,
  expectedHead: Proposal.expectedHead,
  approvedCommit: Proposal.newHead,
};

class Fixture {
  now = Now;
  readonly signer: Ed25519RecordSigner;
  readonly verifier: Ed25519RecordVerifier;
  readonly writer: SignedPushApprovalStore;
  readonly reader: SignedPushApprovalStore;

  constructor(readonly root: string) {
    const keys = generateRecordKeys();
    this.signer = Ed25519RecordSigner.fromBase64(keys.privateKey);
    this.verifier = Ed25519RecordVerifier.fromBase64(keys.publicKey);
    const options = {
      directory: root,
      repositoryId: Proposal.repositoryId,
      verifier: this.verifier,
      now: () => this.now,
    };
    this.writer = new SignedPushApprovalStore({
      ...options,
      signer: this.signer,
    });
    this.reader = new SignedPushApprovalStore(options);
  }

  static async create() {
    return new Fixture(await mkdtemp(join(tmpdir(), "air-push-approval-")));
  }

  async approve() {
    await this.writer.approve(Proposal, Now + 60_000);
  }

  async file(): Promise<string> {
    const names = await readdir(this.root);
    assert.equal(names.length, 1);
    return join(this.root, names[0]);
  }

  async envelope(): Promise<{ encoded: string; signature: string }> {
    return JSON.parse(await readFile(await this.file(), "utf8"));
  }

  async dispose() {
    await chmod(this.root, 0o700);
    await rm(this.root, { recursive: true, force: true });
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const fixture = await Fixture.create();
  try {
    await run(fixture);
  } finally {
    await fixture.dispose();
  }
}

describe("SignedPushApprovalStore", () => {
  it("reads an exact, independently signed approval with public key only", async () =>
    withFixture(async (f) => {
      assert.equal(await f.reader.approved(Proposal), null);
      await f.approve();
      assert.deepEqual(await f.reader.approved(Proposal), Binding);
      await assert.rejects(
        f.reader.approve(Proposal, Now + 60_000),
        /Only the operator/,
      );
    }));

  it("rejects other repository, issue, ref, old head and new commit", async () =>
    withFixture(async (f) => {
      await f.approve();
      for (const proposal of [
        { ...Proposal, repositoryId: 43 },
        { ...Proposal, issue: 13, ref: "refs/heads/air/issue-13" },
        { ...Proposal, ref: "refs/heads/main" },
        { ...Proposal, expectedHead: "c".repeat(40) },
        { ...Proposal, newHead: "c".repeat(40) },
      ])
        assert.equal(await f.reader.approved(proposal), null);
    }));

  it("rejects expired and not-yet-issued approvals", async () =>
    withFixture(async (f) => {
      await f.approve();
      f.now = Now - 1;
      assert.equal(await f.reader.approved(Proposal), null);
      f.now = Now + 59_999;
      assert.deepEqual(await f.reader.approved(Proposal), Binding);
      f.now = Now + 60_000;
      assert.equal(await f.reader.approved(Proposal), null);
    }));

  it("denies attempts to mint invalid or overly long approvals", async () =>
    withFixture(async (f) => {
      await assert.rejects(
        f.writer.approve(Proposal, Now),
        /Invalid approval lifetime/,
      );
      await assert.rejects(
        f.writer.approve(Proposal, Now + 15 * 60_000 + 1),
        /Invalid approval lifetime/,
      );
      await assert.rejects(
        f.writer.approve({ ...Proposal, ref: "refs/heads/main" }, Now + 60_000),
        /Invalid approval request/,
      );
      assert.equal(await f.reader.approved(Proposal), null);
    }));

  it("rejects tampered contents and a signature from a different key or purpose", async () =>
    withFixture(async (f) => {
      await f.approve();
      const original = await f.envelope();
      const file = await f.file();
      const scope = { sourceId: Proposal.repositoryId, issue: Proposal.issue };
      const otherKey = Ed25519RecordSigner.fromBase64(
        generateRecordKeys().privateKey,
      );
      const changed = original.encoded.replace(
        String(Now + 60_000),
        String(Now + 120_000),
      );
      for (const candidate of [
        { ...original, encoded: changed },
        {
          ...original,
          signature: otherKey
            .forDomain(SignatureDomain.PushApproval)
            .sign(scope, original.encoded),
        },
        {
          ...original,
          signature: f.signer
            .forDomain(SignatureDomain.ProtectedChangeApproval)
            .sign(scope, original.encoded),
        },
        {
          ...original,
          signature: f.signer
            .forDomain(SignatureDomain.Record)
            .sign(scope, original.encoded),
        },
      ]) {
        await writeFile(file, JSON.stringify(candidate));
        assert.equal(await f.reader.approved(Proposal), null);
      }
    }));

  it("rejects an approval copied into a different tuple slot", async () =>
    withFixture(async (f) => {
      await f.approve();
      const replacement = { ...Proposal, newHead: "c".repeat(40) };
      const changed = { ...Binding, approvedCommit: replacement.newHead };
      const digest = createHash("sha256")
        .update(JSON.stringify(changed))
        .digest("hex");
      await writeFile(
        join(f.root, `${digest}.json`),
        await readFile(await f.file()),
        { mode: 0o600 },
      );
      assert.equal(await f.reader.approved(replacement), null);
    }));

  it("rejects untrusted directory, permissive files, symlinks and oversized data", async () =>
    withFixture(async (f) => {
      await f.approve();
      const file = await f.file();
      const original = await readFile(file);
      await chmod(f.root, 0o755);
      assert.equal(await f.reader.approved(Proposal), null);
      await chmod(f.root, 0o700);
      await chmod(file, 0o644);
      assert.equal(await f.reader.approved(Proposal), null);
      await chmod(file, 0o600);
      await writeFile(file, "x".repeat(4097));
      assert.equal(await f.reader.approved(Proposal), null);
      await rm(file);
      const target = join(f.root, "another.json");
      await writeFile(target, original, { mode: 0o600 });
      await symlink(target, file);
      assert.equal(await f.reader.approved(Proposal), null);
    }));

  it("allows an operator to atomically refresh an approval", async () =>
    withFixture(async (f) => {
      await f.approve();
      f.now = Now + 61_000;
      assert.equal(await f.reader.approved(Proposal), null);
      await f.writer.approve(Proposal, f.now + 60_000);
      assert.deepEqual(await f.reader.approved(Proposal), Binding);
      assert.equal((await readdir(f.root)).length, 1);
    }));
});

class Remote {
  calls: string[] = [];
  repositoryIds = [42, 42];
  ref = Proposal.ref;
  head = Proposal.expectedHead;
  onRead = () => {};
  readonly request: HttpRequest = async (url) => {
    this.calls.push(url);
    this.onRead();
    const body = url.includes("/git/ref/")
      ? { ref: this.ref, object: { sha: this.head } }
      : { id: this.repositoryIds.shift() };
    return { ok: true, status: 200, json: async () => body };
  };
  client() {
    return new GitHubRestClient({
      owner: "example",
      repo: "project",
      token: "read-fixture",
      request: this.request,
    });
  }
}

describe("GitHubQuarantinePushEvidenceProvider", () => {
  const proposal = { ...Proposal, changedPaths: [] };
  it("uses a real signed approval and live remote head without requiring the new object on GitHub", async () =>
    withFixture(async (f) => {
      const remote = new Remote();
      const provider = new GitHubQuarantinePushEvidenceProvider(
        remote.client(),
        f.reader,
        42,
      );
      assert.equal(await provider.load(proposal), null);
      assert.equal(remote.calls.length, 0);
      await f.approve();
      assert.deepEqual(await provider.load(proposal), {
        authorized: true,
        repositoryId: 42,
        issue: 12,
        ref: Proposal.ref,
        currentHead: Proposal.expectedHead,
        approvedCommit: Proposal.newHead,
      });
      assert.equal(remote.calls.length, 3);
      assert.equal(
        remote.calls.some((url) => url.includes("/compare/")),
        false,
      );
    }));

  it("denies stale head, changed repository identity and unexpected ref", async () =>
    withFixture(async (f) => {
      await f.approve();
      for (const change of [
        (r: Remote) => {
          r.head = "c".repeat(40);
        },
        (r: Remote) => {
          r.repositoryIds = [42, 43];
        },
        (r: Remote) => {
          r.ref = "refs/heads/air/issue-13";
        },
      ]) {
        const remote = new Remote();
        change(remote);
        const provider = new GitHubQuarantinePushEvidenceProvider(
          remote.client(),
          f.reader,
          42,
        );
        assert.equal(await provider.load(proposal), null);
      }
    }));

  it("rejects approval expiring while remote evidence is read", async () =>
    withFixture(async (f) => {
      await f.approve();
      const remote = new Remote();
      remote.onRead = () => {
        f.now = Now + 60_000;
      };
      const provider = new GitHubQuarantinePushEvidenceProvider(
        remote.client(),
        f.reader,
        42,
      );
      assert.equal(await provider.load(proposal), null);
    }));
});

describe("SignedPushApprovalStore transport (ADR-0019 §3)", () => {
  it("imports a host-signed envelope with the public key only", async () =>
    withFixture(async (f) => {
      // Arrange
      const envelope = f.writer.sign(Proposal, Now + 60_000);

      // Act
      const imported = await f.reader.import(envelope);

      // Assert
      assert.deepEqual(imported, Proposal);
      assert.deepEqual(await f.reader.approved(Proposal), Binding);
    }));

  it("refuses a tampered, foreign-key or expired envelope", async () =>
    withFixture(async (f) => {
      // Arrange
      const envelope = f.writer.sign(Proposal, Now + 60_000);
      const other = Ed25519RecordSigner.fromBase64(
        generateRecordKeys().privateKey,
      );
      const foreign = new SignedPushApprovalStore({
        directory: f.root,
        repositoryId: 42,
        signer: other,
        verifier: other.verifier,
        now: () => f.now,
      }).sign(Proposal, Now + 60_000);
      const tampered = {
        ...envelope,
        encoded: envelope.encoded.replace("b".repeat(40), "c".repeat(40)),
      };

      // Act and Assert
      await assert.rejects(f.reader.import(tampered), /signature/);
      await assert.rejects(f.reader.import(foreign), /signature/);
      f.now = Now + 60_000;
      await assert.rejects(f.reader.import(envelope), /expired/);
      assert.deepEqual(await readdir(f.root), []);
    }));

  it("signs without touching the directory", async () =>
    withFixture(async (f) => {
      // Act
      const envelope = f.writer.sign(Proposal, Now + 60_000);

      // Assert
      assert.equal(typeof envelope.signature, "string");
      assert.deepEqual(await readdir(f.root), []);
      assert.throws(() => f.reader.sign(Proposal, Now + 60_000), /operator/);
    }));
});
