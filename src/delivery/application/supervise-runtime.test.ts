import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RuntimeRole, SuperviseRuntime } from "./supervise-runtime.js";
import type {
  RuntimeLifecyclePort,
  RuntimeService,
} from "./supervise-runtime.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class Service implements RuntimeService {
  readonly readiness = deferred();
  readonly termination = deferred();
  readonly ready = this.readiness.promise;
  readonly exited = this.termination.promise;
  stopFails = false;

  constructor(private readonly onStop: () => void) {}

  async stop(): Promise<void> {
    this.onStop();
    if (this.stopFails) throw new Error("private adapter failure");
    this.termination.resolve();
  }
}

class Lifecycle implements RuntimeLifecyclePort {
  readonly events: string[] = [];
  readonly services = new Map<RuntimeRole, Service>();
  readonly drain = deferred();
  holdRole?: RuntimeRole;
  failRole?: RuntimeRole;

  start(role: RuntimeRole): RuntimeService {
    this.events.push(`start:${role}`);
    if (role === this.failRole) throw new Error("private startup failure");
    const service = new Service(() => this.events.push(`stop:${role}`));
    this.services.set(role, service);
    if (role !== this.holdRole) service.readiness.resolve();
    return service;
  }

  waitForDrain(): Promise<void> {
    this.events.push("drain");
    return this.drain.promise;
  }
}

const starts = [
  "start:push",
  "start:command",
  "start:ui",
  "start:poller",
  "start:queue",
];
const intakeStops = ["stop:poller", "stop:queue", "drain"];
const supportStops = ["stop:ui", "stop:command", "stop:push"];

describe("SuperviseRuntime", () => {
  it("starts roles in dependency order; waits for drain before stopping brokers", async () => {
    const lifecycle = new Lifecycle();
    const controller = new AbortController();
    const run = new SuperviseRuntime(lifecycle).run(controller.signal);
    await tick();
    assert.deepEqual(lifecycle.events, starts);

    controller.abort();
    await tick();
    assert.deepEqual(lifecycle.events, [...starts, ...intakeStops]);

    lifecycle.drain.resolve();
    await run;
    assert.deepEqual(lifecycle.events, [
      ...starts,
      ...intakeStops,
      ...supportStops,
    ]);
  });

  it("does not launch intake until brokers report readiness", async () => {
    const lifecycle = new Lifecycle();
    lifecycle.holdRole = RuntimeRole.Command;
    const controller = new AbortController();
    const run = new SuperviseRuntime(lifecycle).run(controller.signal);
    await tick();
    assert.deepEqual(lifecycle.events, starts.slice(0, 2));

    controller.abort();
    await run;
    assert.deepEqual(lifecycle.events, [
      "start:push",
      "start:command",
      "stop:command",
      "stop:push",
    ]);
  });

  it("stops on unexpected exit without restarting or losing drain protection", async () => {
    const lifecycle = new Lifecycle();
    const run = new SuperviseRuntime(lifecycle).run(
      new AbortController().signal,
    );
    const failure = assert.rejects(run, /Runtime service failed/);
    await tick();

    lifecycle.services.get(RuntimeRole.Poller)?.termination.resolve();
    await tick();
    assert.deepEqual(lifecycle.events, [...starts, ...intakeStops]);
    lifecycle.drain.resolve();
    await failure;
    assert.deepEqual(lifecycle.events, [
      ...starts,
      ...intakeStops,
      ...supportStops,
    ]);
  });

  it("rolls back partial startup without starting queue or poller", async () => {
    const lifecycle = new Lifecycle();
    lifecycle.failRole = RuntimeRole.Ui;
    await assert.rejects(
      new SuperviseRuntime(lifecycle).run(new AbortController().signal),
      /Runtime service failed/,
    );
    assert.deepEqual(lifecycle.events, [
      "start:push",
      "start:command",
      "start:ui",
      "stop:command",
      "stop:push",
    ]);
  });

  it("drains even when the queue fails before reporting readiness", async () => {
    const lifecycle = new Lifecycle();
    lifecycle.holdRole = RuntimeRole.Queue;
    const run = new SuperviseRuntime(lifecycle).run(
      new AbortController().signal,
    );
    const failure = assert.rejects(run, /Runtime service failed/);
    await tick();

    lifecycle.services
      .get(RuntimeRole.Queue)
      ?.readiness.reject(new Error("private readiness failure"));
    await tick();
    const expected = [...starts, "stop:poller", "stop:queue", "drain"];
    assert.deepEqual(lifecycle.events, expected);
    lifecycle.drain.resolve();
    await failure;
    assert.deepEqual(lifecycle.events, [...expected, ...supportStops]);
  });

  it("retains brokers when inventory cannot establish drain", async () => {
    const lifecycle = new Lifecycle();
    const controller = new AbortController();
    const run = new SuperviseRuntime(lifecycle).run(controller.signal);
    const failure = assert.rejects(
      run,
      /Agent drain unconfirmed; brokers retained/,
    );
    await tick();

    controller.abort();
    await tick();
    lifecycle.drain.reject(new Error("private inventory failure"));
    await failure;
    assert.deepEqual(lifecycle.events, [...starts, ...intakeStops]);
  });

  it("attempts both intake stops but retains brokers if either is unconfirmed", async () => {
    const lifecycle = new Lifecycle();
    const controller = new AbortController();
    const run = new SuperviseRuntime(lifecycle).run(controller.signal);
    const failure = assert.rejects(
      run,
      /Intake stop unconfirmed; brokers retained/,
    );
    await tick();

    const poller = lifecycle.services.get(RuntimeRole.Poller);
    assert.ok(poller);
    poller.stopFails = true;
    controller.abort();
    await failure;
    assert.deepEqual(lifecycle.events, [
      ...starts,
      "stop:poller",
      "stop:queue",
    ]);
  });

  it("does not start anything when already cancelled", async () => {
    const lifecycle = new Lifecycle();
    await new SuperviseRuntime(lifecycle).run(AbortSignal.abort());
    assert.deepEqual(lifecycle.events, []);
  });
});
