import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeRole } from "../../application/supervise-runtime.js";
import {
  ContainerRuntimeServices,
  type DockerCommand,
} from "./container-runtime-services.js";

const project = `air-${"a".repeat(24)}`;
const settings = {
  project,
  planFile: "/private/air/roles.json",
  dockerSocket: "/var/run/docker.sock",
  path: "/usr/bin:/bin",
  home: "/home/operator",
  readyTimeoutMs: 200,
  stopTimeoutMs: 200,
  pollMs: 1,
};
const id = (n: string) => n.repeat(64);
const Ids: Record<string, string> = {
  "volume-init": id("0"),
  push: id("1"),
  poller: id("2"),
};

/** A scripted engine: services start as given, waits resolve on SIGTERM. */
class FakeEngine {
  readonly calls: string[] = [];
  readonly health: Record<string, string[]> = {};
  initExit = "0";
  stopExit = "0";
  upFails = false;
  private readonly waits = new Map<string, (code: string) => void>();

  readonly docker: DockerCommand = async (args) => {
    this.calls.push(args.join(" "));
    if (args[0] === "compose") return this.compose(args);
    if (args[0] === "inspect") {
      const service = this.serviceOf(args.at(-1)!);
      return (
        (this.health[service] ?? ["running healthy"]).shift() ??
        "running healthy"
      );
    }
    if (args[0] === "kill") {
      this.waits.get(args.at(-1)!)?.(this.stopExit);
      return "";
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };

  readonly waiter: DockerCommand = async (args) => {
    this.calls.push(args.join(" "));
    if (args[1] === Ids["volume-init"]) return this.initExit + "\n";
    return new Promise((resolve) =>
      this.waits.set(args[1], (code) => resolve(code + "\n")),
    );
  };

  /** Ends the container once the adapter is waiting for it. */
  async exit(service: string, code: string): Promise<void> {
    while (!this.waits.has(Ids[service]))
      await new Promise((resolve) => setImmediate(resolve));
    this.waits.get(Ids[service])?.(code);
  }

  private compose(args: readonly string[]): string {
    const command = args[7];
    const service = args.at(-1)!;
    if (command === "up" && this.upFails) throw new Error("raw compose error");
    if (command === "ps") return Ids[service] ? Ids[service] + "\n" : "";
    return "";
  }

  private serviceOf(container: string): string {
    return Object.keys(Ids).find((name) => Ids[name] === container) ?? "";
  }
}

function services(engine: FakeEngine, drained: string[] = []) {
  return new ContainerRuntimeServices(
    settings,
    { waitForDrain: async () => void drained.push("drained") },
    engine.docker,
    engine.waiter,
  );
}

test("initializes volumes once, then starts a role and waits for health", async () => {
  // Arrange
  const engine = new FakeEngine();
  engine.health.push = ["created", "running starting", "running healthy"];
  const lifecycle = services(engine);

  // Act
  const push = lifecycle.start(RuntimeRole.Push);
  await push.ready;
  const poller = lifecycle.start(RuntimeRole.Poller);
  await poller.ready;

  // Assert
  const ups = engine.calls.filter((c) => c.includes(" up "));
  assert.equal(ups.length, 3);
  assert.match(
    ups[0],
    /--env-file \/dev\/null --project-name air-a{24} --file \/private\/air\/roles\.json up --detach --force-recreate --no-deps --no-build --pull never volume-init$/,
  );
  assert.match(ups[1], / push$/);
  assert.equal(
    engine.calls.filter((c) => c === `wait ${Ids["volume-init"]}`).length,
    1,
  );
});

test("stops with SIGTERM and confirms a clean exit; never kills", async () => {
  // Arrange
  const engine = new FakeEngine();
  const push = services(engine).start(RuntimeRole.Push);
  await push.ready;

  // Act
  await push.stop();
  await push.exited;

  // Assert
  assert.ok(engine.calls.includes(`kill --signal SIGTERM ${Ids.push}`));
  assert.ok(
    !engine.calls.some(
      (c) => c.includes("SIGKILL") || c.startsWith("rm") || c.includes(" down"),
    ),
  );
});

test("a non-zero exit after SIGTERM does not confirm the stop", async () => {
  // Arrange
  const engine = new FakeEngine();
  engine.stopExit = "1";
  const push = services(engine).start(RuntimeRole.Push);
  await push.ready;

  // Act
  const stopping = push.stop();

  // Assert
  await assert.rejects(stopping, /stop unconfirmed/);
});

test("an unsolicited exit fails readiness and never counts as a clean stop", async () => {
  // Arrange
  const engine = new FakeEngine();
  engine.health.push = [
    "running starting",
    "running starting",
    "running starting",
  ];
  const push = services(engine).start(RuntimeRole.Push);

  // Act
  await engine.exit("push", "0");
  await push.exited;

  // Assert
  await assert.rejects(push.ready, /readiness unconfirmed/);
  await assert.rejects(push.stop(), /stop unconfirmed/);
});

test("unhealthy or a timeout fails readiness", async () => {
  // Arrange
  const unhealthy = new FakeEngine();
  unhealthy.health.push = ["running unhealthy"];
  const slow = new FakeEngine();
  slow.health.push = Array(10_000).fill("running starting");

  // Act
  const first = services(unhealthy).start(RuntimeRole.Push).ready;
  const second = services(slow).start(RuntimeRole.Push).ready;

  // Assert
  await assert.rejects(first, /readiness unconfirmed/);
  await assert.rejects(second, /readiness unconfirmed/);
});

test("failed volume initialization starts no role and stops cleanly", async () => {
  // Arrange
  const engine = new FakeEngine();
  engine.initExit = "1";
  const push = services(engine).start(RuntimeRole.Push);

  // Act
  const ready = push.ready;

  // Assert
  await assert.rejects(ready, /readiness unconfirmed/);
  await push.stop();
  assert.ok(
    !engine.calls.some((c) => c.endsWith(" push") && c.includes(" up ")),
  );
});

test("a failed `up` that created nothing stops cleanly; raw output stays hidden", async () => {
  // Arrange
  const engine = new FakeEngine();
  const lifecycle = services(engine);
  await lifecycle.start(RuntimeRole.Push).ready;
  engine.upFails = true;

  // Act
  const ui = lifecycle.start(RuntimeRole.Ui);

  // Assert
  await assert.rejects(
    ui.ready,
    (error: Error) => !error.message.includes("raw"),
  );
  await ui.stop();
});

test("drain is the inventory's; settings are validated", async () => {
  // Arrange
  const drained: string[] = [];
  const lifecycle = services(new FakeEngine(), drained);

  // Act
  await lifecycle.waitForDrain();

  // Assert
  assert.deepEqual(drained, ["drained"]);
  const bad = [
    { ...settings, project: "air" },
    { ...settings, planFile: "roles.json" },
    { ...settings, dockerSocket: "/a/../docker.sock" },
  ];
  for (const each of bad)
    assert.throws(
      () =>
        new ContainerRuntimeServices(each, {
          waitForDrain: async () => undefined,
        }),
    );
});
