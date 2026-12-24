import assert from "node:assert/strict";
import { test } from "node:test";
import { RunManagedRuntime } from "./run-managed-runtime.js";
import type { RuntimeRole, RuntimeService } from "./supervise-runtime.js";

class Fixture {
  readonly events: string[] = [];
  readonly controller = new AbortController();
  failAdmission = false;
  failInventory = false;
  failDrain = false;
  failStop = false;

  runtime() {
    return new RunManagedRuntime(
      {
        acquire: async () => {
          this.events.push("acquire");
          return {
            release: async () => {
              this.events.push("release");
            },
          };
        },
      },
      {
        verify: async () => {
          this.events.push("admission");
          if (this.failAdmission) throw new Error("private");
        },
      },
      {
        requireEmpty: async () => {
          this.events.push("inventory");
          if (this.failInventory) throw new Error("private");
        },
        waitForDrain: async () => {
          this.events.push("drain");
          if (this.failDrain) throw new Error("private");
        },
      },
      { start: (role) => this.start(role) },
    );
  }

  private start(role: RuntimeRole): RuntimeService {
    this.events.push(`start:${role}`);
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    if (role === "poller") setImmediate(() => this.controller.abort());
    return {
      ready: Promise.resolve(),
      exited,
      stop: async () => {
        this.events.push(`stop:${role}`);
        if (this.failStop && role === "queue") throw new Error("private");
        exit();
      },
    };
  }
}

const started = [
  "acquire",
  "admission",
  "inventory",
  "start:push",
  "start:command",
  "start:ui",
  "start:queue",
  "start:poller",
];
const intake = ["stop:poller", "stop:queue"];

test("holds ownership from admission until confirmed drain and shutdown", async () => {
  const fixture = new Fixture();
  await fixture.runtime().run(fixture.controller.signal);
  assert.deepEqual(fixture.events, [
    ...started,
    ...intake,
    "drain",
    "stop:ui",
    "stop:command",
    "stop:push",
    "release",
  ]);
});

test("admission and retained-container refusal release lease without starting roles", async () => {
  const admission = new Fixture();
  admission.failAdmission = true;
  await assert.rejects(
    admission.runtime().run(admission.controller.signal),
    /admission refused/,
  );
  assert.deepEqual(admission.events, ["acquire", "admission", "release"]);
  const inventory = new Fixture();
  inventory.failInventory = true;
  await assert.rejects(
    inventory.runtime().run(inventory.controller.signal),
    /admission refused/,
  );
  assert.deepEqual(inventory.events, [
    "acquire",
    "admission",
    "inventory",
    "release",
  ]);
});

test("uncertain drain retains ownership and brokers", async () => {
  const fixture = new Fixture();
  fixture.failDrain = true;
  await assert.rejects(
    fixture.runtime().run(fixture.controller.signal),
    /drain unconfirmed/,
  );
  assert.deepEqual(fixture.events, [...started, ...intake, "drain"]);
});

test("unconfirmed intake exit retains ownership and brokers", async () => {
  const fixture = new Fixture();
  fixture.failStop = true;
  await assert.rejects(
    fixture.runtime().run(fixture.controller.signal),
    /Intake stop unconfirmed/,
  );
  assert.deepEqual(fixture.events, [...started, ...intake]);
});
