import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DefaultBranchAdmission,
  DefaultBranchIntegrity,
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
  readonly events: AuditEvent[] = [];
  unavailable = false;
  readonly history = {
    head: async () => {
      if (this.unavailable) throw new Error("offline");
      return this.head;
    },
    firstParent: async (revision: string) => this.parents.get(revision) ?? null,
    approvedMerge: async (revision: string, ids: readonly number[]) =>
      ids[0] === 7 && this.approved.has(revision),
  };
  readonly store = {
    load: async () => this.state,
    save: async (state: BranchCheckpoint) => {
      this.state = state;
    },
  };
  monitor() {
    return new DefaultBranchIntegrity(this.history, this.store, BASE, [7], {
      record: async (event) => {
        this.events.push(event);
      },
    });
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
});
