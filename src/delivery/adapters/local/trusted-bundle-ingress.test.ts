import assert from "node:assert/strict";
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  IngressResult,
  MaxPushBundleBytes,
  SubmissionOutcome,
  TrustedBundleIngress,
} from "./trusted-bundle-ingress.js";
import type { PushRequest } from "../github/trusted-push-broker.js";

const Proposal = {
  repositoryId: 42,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
};
const Bytes = Buffer.from([0, 1, 2, 255]);

async function* chunks(...values: unknown[]) {
  for (const value of values) yield value;
}

class Fixture {
  readonly ingress: TrustedBundleIngress;
  readonly proposals: PushRequest[] = [];
  decision: SubmissionOutcome = SubmissionOutcome.Published;

  constructor(readonly root: string) {
    this.ingress = this.create(root);
  }

  create(root: string) {
    return new TrustedBundleIngress(root, 42, {
      submit: (input) => this.publish(input),
    });
  }

  async publish(input: { bundlePath: string; proposal: PushRequest }) {
    const { bundlePath, proposal } = input;
    const info = await lstat(bundlePath);
    assert.equal(dirname(dirname(bundlePath)), this.root);
    assert.ok(info.isFile());
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal(info.nlink, 1);
    assert.deepEqual(await readFile(bundlePath), Bytes);
    this.proposals.push(proposal);
    return this.decision;
  }

  staged() {
    return readdir(this.root);
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "air-bundle-ingress-"));
  try {
    await run(new Fixture(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("TrustedBundleIngress", () => {
  it("writes only received bytes and removes the private snapshot", async () =>
    withFixture(async (f) => {
      const body = chunks(Bytes.subarray(0, 2), Bytes.subarray(2));
      const result = await f.ingress.submit(Proposal, Bytes.length, body);
      assert.equal(result, IngressResult.Published);
      assert.deepEqual(f.proposals, [Proposal]);
      assert.deepEqual(await f.staged(), []);
    }));

  it("rejects truncated, oversized and nonbinary bodies", async () =>
    withFixture(async (f) => {
      for (const body of [
        chunks(Bytes.subarray(0, 2)),
        chunks(Bytes, Bytes),
        chunks("not binary"),
      ]) {
        const result = await f.ingress.submit(Proposal, Bytes.length, body);
        assert.equal(result, IngressResult.Invalid);
        assert.deepEqual(await f.staged(), []);
      }
      assert.deepEqual(f.proposals, []);
    }));

  it("rejects untrusted metadata and invalid declared sizes", async () =>
    withFixture(async (f) => {
      for (const proposal of [
        { ...Proposal, bundlePath: "/etc/passwd" },
        { ...Proposal, repositoryId: 43 },
        { ...Proposal, authorized: true },
      ]) {
        const body = chunks(Bytes);
        assert.equal(
          await f.ingress.submit(proposal, Bytes.length, body),
          IngressResult.Invalid,
        );
      }
      for (const size of [0, -1, MaxPushBundleBytes + 1]) {
        assert.equal(
          await f.ingress.submit(Proposal, size, chunks(Bytes)),
          IngressResult.Invalid,
        );
      }
      assert.deepEqual(f.proposals, []);
      assert.deepEqual(await f.staged(), []);
    }));

  it("cleans a failed upload and permits the next request", async () =>
    withFixture(async (f) => {
      async function* interrupted() {
        yield Bytes;
        throw new Error("interrupted upload");
      }
      const failed = await f.ingress.submit(
        Proposal,
        Bytes.length,
        interrupted(),
      );
      assert.equal(failed, IngressResult.Unavailable);
      assert.deepEqual(await f.staged(), []);
      assert.deepEqual(f.proposals, []);
      const ok = await f.ingress.submit(Proposal, Bytes.length, chunks(Bytes));
      assert.equal(ok, IngressResult.Published);
    }));

  it("refuses an ingress root that is a symlink", async () =>
    withFixture(async (f) => {
      const link = join(f.root, "link");
      await symlink(f.root, link);
      const ingress = f.create(link);
      const body = chunks(Bytes);
      const result = await ingress.submit(Proposal, Bytes.length, body);
      assert.equal(result, IngressResult.Unavailable);
      assert.deepEqual(f.proposals, []);
      assert.deepEqual(await f.staged(), ["link"]);
    }));

  it("cleans up after broker denial and ambiguous publication", async () =>
    withFixture(async (f) => {
      f.decision = SubmissionOutcome.Denied;
      const denied = await f.ingress.submit(
        Proposal,
        Bytes.length,
        chunks(Bytes),
      );
      assert.equal(denied, IngressResult.Denied);
      assert.deepEqual(await f.staged(), []);
      f.decision = SubmissionOutcome.Unavailable;
      const failed = await f.ingress.submit(
        Proposal,
        Bytes.length,
        chunks(Bytes),
      );
      assert.equal(failed, IngressResult.Unavailable);
      assert.deepEqual(await f.staged(), []);
    }));

  it("reports a held bundle and a full held store", async () =>
    withFixture(async (f) => {
      // Arrange
      f.decision = SubmissionOutcome.Held;

      // Act
      const held = await f.ingress.submit(
        Proposal,
        Bytes.length,
        chunks(Bytes),
      );
      f.decision = SubmissionOutcome.Full;
      const full = await f.ingress.submit(
        Proposal,
        Bytes.length,
        chunks(Bytes),
      );

      // Assert
      assert.equal(held, IngressResult.Held);
      assert.equal(full, IngressResult.Busy);
      assert.deepEqual(await f.staged(), []);
    }));
});
