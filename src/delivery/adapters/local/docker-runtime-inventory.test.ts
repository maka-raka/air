import assert from "node:assert/strict";
import { test } from "node:test";
import { DockerRuntimeInventory } from "./docker-runtime-inventory.js";

const settings = {
  repositoryId: 42,
  dockerSocket: "/trusted/docker.sock",
  path: "/bin",
  home: "/trusted/home",
};
const row = (state: string, id = "a".repeat(64), scope = "42") =>
  `${id}\t${scope}\t${state}\n`;

test("strict empty startup uses exact repository, daemon and clean environment", async () => {
  const inventory = new DockerRuntimeInventory(settings, async (args, env) => {
    assert.deepEqual(args.slice(0, 7), [
      "--host",
      "unix:///trusted/docker.sock",
      "ps",
      "--all",
      "--no-trunc",
      "--filter",
      "label=air.agent.broker-repository=42",
    ]);
    assert.equal(args[7], "--format");
    assert.deepEqual(env, { PATH: "/bin", HOME: "/trusted/home" });
    return "";
  });
  await inventory.requireEmpty();
  await inventory.waitForDrain();
});

test("refuses retained exited containers on startup but allows confirmed exited containers at shutdown", async () => {
  const inventory = new DockerRuntimeInventory(settings, async () =>
    row("exited"),
  );
  await assert.rejects(inventory.requireEmpty(), /Retained runtime/);
  await inventory.waitForDrain();
});

test("waits for every non-exited container including paused and created", async () => {
  const states = [
    "created",
    "paused",
    "restarting",
    "removing",
    "dead",
    "running",
    "exited",
  ];
  let reads = 0;
  const inventory = new DockerRuntimeInventory(
    settings,
    async () => row(states[reads++]),
    async () => undefined,
  );
  await inventory.waitForDrain();
  assert.equal(reads, states.length);
});

test("refuses malformed, unknown, foreign or duplicate inventory rather than reporting empty", async () => {
  for (const raw of [
    "\n",
    row("unknown"),
    row("exited", "bad"),
    row("exited", "a".repeat(64), "99"),
    row("exited") + row("exited"),
  ]) {
    const inventory = new DockerRuntimeInventory(settings, async () => raw);
    await assert.rejects(inventory.waitForDrain());
  }
});

test("bounded drain leaves running containers untouched and refuses unavailable inventory", async () => {
  let clock = 0;
  const busy = new DockerRuntimeInventory(
    settings,
    async () => row("running"),
    async (ms) => {
      clock += ms;
    },
    () => clock,
    100,
  );
  await assert.rejects(busy.waitForDrain(), /drain timeout/);
  const unavailable = new DockerRuntimeInventory(settings, async () => {
    throw new Error("sensitive daemon details");
  });
  await assert.rejects(unavailable.waitForDrain(), {
    message: "Runtime inventory unavailable",
  });
});
