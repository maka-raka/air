import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DeliveryPhase } from "../domain/state-machine.js";
import type { ExitedRun } from "../application/recover-dead-runs.js";
import { TrustedBrokerQueueRuntime } from "./trusted-broker-queue-runtime.js";

const launch = {
  issue: 7,
  phase: DeliveryPhase.Build,
  requestedAt: "2026-12-17T00:00:00.000Z",
};
const dead = { name: "run-7", issue: 7, exitCode: 137 };
const credential = {
  token: "read-only-fixture",
  repositoryId: 42,
  expiresAt: 1_800_000_000_000,
};

class Fixture {
  readonly calls: unknown[] = [];
  running: readonly number[] = [];
  exited: readonly ExitedRun[] = [dead];
  finishers: readonly string[] = [];
  failSocket = false;
  failProvisioning = false;
  readonly runtime = new TrustedBrokerQueueRuntime(
    {
      running: async () => this.running,
      runs: async () => [],
      exited: async () => this.exited,
      finishers: async () => this.finishers,
    },
    (issue) => ({
      verifyTransport: async (checked) => {
        assert.equal(checked, issue);
        this.calls.push(["verify", issue]);
        if (this.failSocket) throw new Error("private fixture");
      },
      startRun: async (entry, token, model) => {
        this.calls.push(["start", entry, token, model]);
      },
      finishRun: async (run, token) => {
        this.calls.push(["finish", run, token]);
      },
    }),
    {
      issue: async () => {
        this.calls.push(["issue"]);
        return credential;
      },
    },
    2,
    {
      ensure: async (issue) => {
        this.calls.push(["ensure", issue]);
        if (this.failProvisioning) throw new Error("private fixture");
      },
    },
  );
}

describe("TrustedBrokerQueueRuntime", () => {
  it("checks the per-issue transport before minting checkout access", async () => {
    const fixture = new Fixture();
    await fixture.runtime.start(launch, "claude-opus-5-5");

    assert.deepEqual(fixture.calls, [
      ["ensure", 7],
      ["verify", 7],
      ["issue"],
      ["start", launch, credential, "claude-opus-5-5"],
    ]);
  });

  it("fails closed without minting or falling back when transport fails", async () => {
    const fixture = new Fixture();
    fixture.failSocket = true;

    await assert.rejects(fixture.runtime.start(launch, null), {
      message: "Broker-only launch refused",
    });
    assert.deepEqual(fixture.calls, [
      ["ensure", 7],
      ["verify", 7],
    ]);
  });

  it("refuses dispatch and recovery when lifecycle provisioning is unavailable", async () => {
    const fixture = new Fixture();
    fixture.failProvisioning = true;
    await assert.rejects(fixture.runtime.start(launch, null), /refused/);
    await assert.rejects(fixture.runtime.finish(dead), /refused/);
    assert.deepEqual(fixture.calls, [
      ["ensure", 7],
      ["ensure", 7],
    ]);
  });

  it("refuses busy and full inventory before obtaining credentials", async () => {
    const fixture = new Fixture();
    fixture.running = [7];
    await assert.rejects(fixture.runtime.start(launch, null), /refused/);
    fixture.running = [8, 9];
    await assert.rejects(fixture.runtime.start(launch, null), /refused/);

    assert.deepEqual(fixture.calls, []);
  });

  it("recovers only a failed run present within the scoped inventory", async () => {
    const fixture = new Fixture();
    await assert.rejects(
      fixture.runtime.finish({ ...dead, name: "legacy" }),
      /refused/,
    );
    await fixture.runtime.finish(dead);

    assert.deepEqual(fixture.calls, [
      ["ensure", 7],
      ["verify", 7],
      ["issue"],
      ["finish", dead, credential],
    ]);
  });

  it("does not recover a run with an existing finisher", async () => {
    const fixture = new Fixture();
    fixture.finishers = [dead.name];
    await assert.rejects(fixture.runtime.finish(dead), /refused/);

    assert.deepEqual(fixture.calls, []);
  });
});
