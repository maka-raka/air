import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  HeldOutcome,
  HeldPushProposalStore,
  HoldResult,
} from "./held-push-proposal-store.js";

const Now = 1_800_000_000_000;
const Limits = { MaxHeld: 2, TtlMs: 1_000 };

function proposal(issue: number, newHead = "b".repeat(40)) {
  return {
    repositoryId: 42,
    issue,
    ref: `refs/heads/air/issue-${issue}`,
    expectedHead: "a".repeat(40),
    newHead,
  };
}

class Fixture {
  readonly quarantine: string;
  readonly bundle: string;
  now = Now;
  readonly store: HeldPushProposalStore;

  constructor(readonly root: string) {
    this.quarantine = join(root, "quarantine");
    this.bundle = join(root, "ingress.bundle");
    this.store = new HeldPushProposalStore(
      this.quarantine,
      42,
      () => this.now,
      Limits,
    );
  }

  async setup() {
    await mkdir(this.quarantine, { mode: 0o700 });
    await writeFile(this.bundle, "bundle", { mode: 0o600 });
  }

  held(issue: number) {
    return join(this.quarantine, "held", String(issue));
  }

  async outcome(issue: number) {
    const text = await readFile(join(this.held(issue), "outcome.json"), "utf8");
    return JSON.parse(text) as { outcome: string; newHead: string };
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "air-held-"));
  try {
    const fixture = new Fixture(root);
    await fixture.setup();
    await run(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("HeldPushProposalStore", () => {
  it("keeps a private copy of the bundle with its tuple", async () =>
    withFixture(async (f) => {
      // Act
      const result = await f.store.hold(f.bundle, proposal(12));
      const pending = await f.store.pending();

      // Assert
      assert.equal(result, HoldResult.Held);
      assert.equal(pending.length, 1);
      assert.deepEqual(pending[0].proposal, proposal(12));
      assert.equal(pending[0].heldAt, Now);
      assert.equal(await readFile(pending[0].bundlePath, "utf8"), "bundle");
      assert.equal((await lstat(pending[0].bundlePath)).mode & 0o777, 0o600);
      assert.equal((await lstat(f.held(12))).mode & 0o777, 0o700);
      assert.equal((await f.outcome(12)).outcome, HeldOutcome.Held);
    }));

  it("refuses a new issue when full but replaces a held one", async () =>
    withFixture(async (f) => {
      // Arrange
      await f.store.hold(f.bundle, proposal(1));
      await f.store.hold(f.bundle, proposal(2));

      // Act
      const full = await f.store.hold(f.bundle, proposal(3));
      const replaced = await f.store.hold(
        f.bundle,
        proposal(2, "c".repeat(40)),
      );

      // Assert
      assert.equal(full, HoldResult.Full);
      assert.equal(replaced, HoldResult.Held);
      const pending = await f.store.pending();
      assert.deepEqual(
        pending.map((item) => [item.proposal.issue, item.proposal.newHead]),
        [
          [1, "b".repeat(40)],
          [2, "c".repeat(40)],
        ],
      );
    }));

  it("settles only the exact tuple and keeps its outcome", async () =>
    withFixture(async (f) => {
      // Arrange
      await f.store.hold(f.bundle, proposal(12));

      // Act
      await f.store.settle(proposal(12, "c".repeat(40)), HeldOutcome.Published);
      const untouched = await f.store.pending();
      await f.store.settle(proposal(12), HeldOutcome.Stale);

      // Assert
      assert.equal(untouched.length, 1);
      assert.deepEqual(await f.store.pending(), []);
      assert.equal((await f.outcome(12)).outcome, HeldOutcome.Stale);
      assert.deepEqual((await readdir(f.held(12))).sort(), [
        "outcome.json",
        "proposal.json",
        "review.txt",
      ]);
    }));

  it("reports expiry from the hold time", async () =>
    withFixture(async (f) => {
      // Arrange
      await f.store.hold(f.bundle, proposal(12));
      const [item] = await f.store.pending();

      // Act
      const fresh = f.store.expired(item);
      f.now = Now + Limits.TtlMs;
      const old = f.store.expired(item);

      // Assert
      assert.equal(fresh, false);
      assert.equal(old, true);
    }));

  it("ignores unreadable or foreign entries and clears staging leftovers", async () =>
    withFixture(async (f) => {
      // Arrange
      await f.store.hold(f.bundle, proposal(12));
      await f.store.hold(f.bundle, proposal(13));
      await writeFile(join(f.held(13), "proposal.json"), "{}");
      await chmod(f.held(12), 0o755);
      await mkdir(join(f.quarantine, "held", ".staging-left"));

      // Act
      const pending = await f.store.pending();
      await f.store.hold(f.bundle, proposal(14));

      // Assert
      assert.deepEqual(pending, []);
      assert.ok(
        !(await readdir(join(f.quarantine, "held"))).includes(".staging-left"),
      );
      await chmod(f.held(12), 0o700);
    }));

  it("has nothing pending before the first hold", async () =>
    withFixture(async (f) => {
      // Act
      const pending = await f.store.pending();

      // Assert
      assert.deepEqual(pending, []);
      assert.deepEqual(await readdir(f.quarantine), []);
    }));
});
