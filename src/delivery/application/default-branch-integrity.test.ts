import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DefaultBranchAdmission,
  DefaultBranchIntegrity,
  MergeEvidence,
  MergeEvidenceGraceMs,
  type BranchCheckpoint,
} from "./default-branch-integrity.js";
import type { AuditEvent } from "./audit.js";

const BASE = "a".repeat(40),
  FIRST = "b".repeat(40),
  SECOND = "c".repeat(40),
  FOREIGN = "d".repeat(40);
class Fixture {
  head = BASE;
  state: BranchCheckpoint | null = null;
  readonly parents = new Map([
    [FIRST, BASE],
    [SECOND, FIRST],
    [FOREIGN, "e".repeat(40)],
  ]);
  readonly approved = new Set([FIRST, SECOND]);
  /** Revisions whose PR association the forge has not indexed yet. */
  readonly unindexed = new Set<string>();
  clock = 0;
  readonly events: AuditEvent[] = [];
  unavailable = false;
  readonly history = {
    head: async () => {
      if (this.unavailable) throw new Error("offline");
      return this.head;
    },
    firstParent: async (revision: string) => this.parents.get(revision) ?? null,
    approvedMerge: async (revision: string, ids: readonly number[]) => {
      if (this.unindexed.has(revision)) return MergeEvidence.Pending;
      return ids[0] === 7 && this.approved.has(revision)
        ? MergeEvidence.Approved
        : MergeEvidence.Unapproved;
    },
  };
  readonly store = {
    load: async () => this.state,
    save: async (state: BranchCheckpoint) => {
      this.state = state;
    },
  };
  monitor() {
    return new DefaultBranchIntegrity(
      this.history,
      this.store,
      BASE,
      [7],
      {
        record: async (event) => {
          this.events.push(event);
        },
      },
      () => this.clock,
    );
  }
  admission() {
    return new DefaultBranchAdmission(this.history, this.store);
  }
}

describe("default branch integrity", () => {
  it("bootstraps from explicit baseline, verifies every merge, and permits matching consumers", async () => {
    const f = new Fixture();
    await assert.rejects(f.admission().verify(), /No healthy/);
    await f.monitor().verify();
    f.head = SECOND;
    await assert.rejects(f.admission().verify(), /stale/);
    await f.monitor().verify();
    assert.deepEqual(f.state, { revision: SECOND, blocked: false });
    await f.admission().verify();
    assert.equal(f.events.at(-1)?.reason, "approved-advance");
  });
  it("rejects an unapproved intermediate revision and latches after restart", async () => {
    const f = new Fixture();
    f.head = SECOND;
    f.approved.delete(FIRST);
    await assert.rejects(f.monitor().verify(), /violation/);
    f.head = BASE;
    await assert.rejects(f.monitor().verify(), /latched/);
    await assert.rejects(f.admission().verify(), /No healthy/);
    assert.deepEqual(f.state, { revision: BASE, blocked: true });
    assert.equal(f.events.at(-1)?.reason, "unapproved-history");
  });
  it("refuses a force-push/rollback or a non-ancestral approved ref", async () => {
    for (const target of [BASE, FOREIGN]) {
      const f = new Fixture();
      f.head = SECOND;
      await f.monitor().verify();
      f.head = target;
      f.approved.add(FOREIGN);
      await assert.rejects(f.monitor().verify(), /violation/);
      assert.equal(f.state?.blocked, true);
    }
  });
  it("fails closed on API outage without overwriting the healthy baseline", async () => {
    const f = new Fixture();
    await f.monitor().verify();
    f.unavailable = true;
    await assert.rejects(f.monitor().verify(), /offline/);
    await assert.rejects(f.admission().verify(), /offline/);
    assert.deepEqual(f.state, { revision: BASE, blocked: false });
    f.unavailable = false;
    await f.monitor().verify();
  });

  it("waits for merge evidence the forge has not indexed yet, without latching", async () => {
    // Arrange
    const f = new Fixture();
    const monitor = f.monitor();
    await monitor.verify();
    f.head = FIRST;
    f.unindexed.add(FIRST);

    // Act
    const waiting = monitor.verify();

    // Assert
    await assert.rejects(waiting, /evidence pending/);
    await assert.rejects(f.admission().verify(), /stale/);
    assert.deepEqual(f.state, { revision: BASE, blocked: false });
    assert.equal(f.events.at(-1)?.reason, "merge-evidence-pending");
    f.unindexed.delete(FIRST);
    f.clock = 60_000;
    await monitor.verify();
    assert.deepEqual(f.state, { revision: FIRST, blocked: false });
  });

  it("latches when merge evidence is still missing after the grace period", async () => {
    // Arrange
    const f = new Fixture();
    const monitor = f.monitor();
    await monitor.verify();
    f.head = FIRST;
    f.unindexed.add(FIRST);
    await assert.rejects(monitor.verify(), /evidence pending/);

    // Act
    f.clock = MergeEvidenceGraceMs;
    const late = monitor.verify();

    // Assert
    await assert.rejects(late, /violation/);
    assert.deepEqual(f.state, { revision: BASE, blocked: true });
  });

  it("does not restart the grace period when the head keeps changing", async () => {
    // Arrange
    const f = new Fixture();
    const monitor = f.monitor();
    await monitor.verify();
    f.head = FOREIGN;
    f.unindexed.add(FOREIGN);
    await assert.rejects(monitor.verify(), /evidence pending/);
    f.clock = MergeEvidenceGraceMs - 1;
    f.head = SECOND;
    f.unindexed.add(SECOND);
    await assert.rejects(monitor.verify(), /evidence pending/);

    // Act
    f.clock = MergeEvidenceGraceMs;
    const late = monitor.verify();

    // Assert
    await assert.rejects(late, /violation/);
    assert.equal(f.state?.blocked, true);
  });

  it("latches at once when an associated merge is not approved", async () => {
    // Arrange
    const f = new Fixture();
    const monitor = f.monitor();
    await monitor.verify();
    f.head = FIRST;
    f.approved.delete(FIRST);

    // Act
    const result = monitor.verify();

    // Assert
    await assert.rejects(result, /violation/);
    assert.equal(f.state?.blocked, true);
  });
});
