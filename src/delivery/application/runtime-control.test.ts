import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RuntimeAction,
  RuntimeControl,
  StopAcknowledged,
} from "./runtime-control.js";
import { RuntimeRole } from "./supervise-runtime.js";

test("status distinguishes startup readiness and stopping; logs contain fixed events", async () => {
  let stops = 0;
  const control = new RuntimeControl(() => stops++);
  assert.match(control.execute(RuntimeAction.Status), /phase=admission/);
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  for (const role of Object.values(RuntimeRole)) {
    await control.track(role, {
      ready: Promise.resolve(),
      exited,
      stop: async () => undefined,
    }).ready;
  }
  assert.match(control.execute(RuntimeAction.Status), /phase=startup-ready/);
  assert.equal(control.execute(RuntimeAction.Down), StopAcknowledged);
  assert.equal(control.execute(RuntimeAction.Down), StopAcknowledged);
  assert.equal(stops, 1);
  assert.match(control.execute(RuntimeAction.Status), /phase=stopping/);
  exit();
  await exited;
  assert.match(control.execute(RuntimeAction.Logs), /queue=exited/);
  for (const action of Object.values(RuntimeAction))
    assert.equal(
      RuntimeControl.validReply(action, control.execute(action)),
      true,
    );
  assert.equal(
    RuntimeControl.validReply(RuntimeAction.Logs, "unexpected output"),
    false,
  );
});

test("readiness failure does not expose the underlying error", async () => {
  const control = new RuntimeControl(() => undefined);
  const service = control.track(RuntimeRole.Push, {
    ready: Promise.reject(new Error("sensitive synthetic detail")),
    exited: new Promise(() => undefined),
    stop: async () => undefined,
  });
  await assert.rejects(service.ready);
  assert.match(control.execute(RuntimeAction.Status), /phase=stopping/);
  assert.match(control.execute(RuntimeAction.Logs), /push=readiness-failed/);
  assert.doesNotMatch(control.execute(RuntimeAction.Logs), /sensitive/);
});
