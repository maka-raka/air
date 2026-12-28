import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { ContainedRuntimeProject } from "./contained-runtime-project.js";

const lock = {
  schemaVersion: 1 as const,
  project: { name: `air-${"a".repeat(24)}`, repository: "example/demo" },
  release: {
    release: "v1.2.3",
    commit: "a".repeat(40),
    runtime: `ghcr.io/maka-raka/air@sha256:${"c".repeat(64)}`,
    agent: `ghcr.io/maka-raka/air-agent@sha256:${"b".repeat(64)}`,
  },
};
const host = {
  dockerSocket: "/var/run/docker.sock",
  path: "/usr/bin",
  home: "/home/operator",
};
const vars: Readonly<Record<RuntimeRole, Record<string, string>>> = {
  [RuntimeRole.Push]: { AIR_PUSH_READ_TOKEN: "push-read" },
  [RuntimeRole.Command]: { AIR_AGENT_TOKEN: "agent-token" },
  [RuntimeRole.Ui]: { AIR_UI_TOKEN: "ui-token" },
  [RuntimeRole.Poller]: { AIR_GITHUB_TOKEN: "poller-token" },
  [RuntimeRole.Queue]: { ANTHROPIC_API_KEY: "model-key" },
};
const snapshot = {
  settings: {
    repository: "example/demo",
    repositoryId: 42,
    dockerSocket: host.dockerSocket,
    egressNetwork: "air-egress",
    egressProxy: "http://172.30.42.2:3128",
  },
  environment: (role: RuntimeRole) => ({ ...vars[role] }),
};
const inventory = { waitForDrain: async () => undefined };

async function privateDirectory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "air-contained-")));
}

test("stages the roles' secrets and a private plan that names them", async () => {
  // Arrange
  const directory = await privateDirectory();
  const project = new ContainedRuntimeProject(
    lock,
    snapshot,
    host,
    async () => 991,
  );

  // Act
  const prepared = await project.prepare(directory, inventory);

  // Assert
  const [staged] = await readdir(directory);
  const planFile = join(directory, staged, "compose.json");
  assert.equal((await stat(planFile)).mode & 0o777, 0o600);
  const text = await readFile(planFile, "utf8");
  for (const role of Object.values(vars))
    for (const value of Object.values(role)) assert.ok(!text.includes(value));
  const plan = JSON.parse(text);
  assert.deepEqual(plan.services.queue.group_add, ["991"]);
  assert.deepEqual(plan.secrets.push_air_push_read_token, {
    file: join(directory, staged, "push", "AIR_PUSH_READ_TOKEN"),
  });
  assert.equal(
    await readFile(
      join(directory, staged, "push", "AIR_PUSH_READ_TOKEN"),
      "utf8",
    ),
    "push-read",
  );
  await prepared.remove();
  await prepared.remove();
  assert.deepEqual(await readdir(directory), []);
});

test("stages nothing when the engine socket can't be probed", async () => {
  // Arrange
  const directory = await privateDirectory();
  const project = new ContainedRuntimeProject(lock, snapshot, host, () =>
    Promise.reject(new Error("Docker engine socket is unavailable")),
  );

  // Act
  const prepared = project.prepare(directory, inventory);

  // Assert
  await assert.rejects(prepared, /engine socket/);
  assert.deepEqual(await readdir(directory), []);
});

test("removes the staged secrets when the plan can't be rendered", async () => {
  // Arrange
  const directory = await privateDirectory();
  const mutable = { ...lock, release: { ...lock.release, runtime: "air:1" } };
  const project = new ContainedRuntimeProject(
    mutable,
    snapshot,
    host,
    async () => 0,
  );

  // Act
  const prepared = project.prepare(directory, inventory);

  // Assert
  await assert.rejects(prepared, /could not be prepared/);
  assert.deepEqual(await readdir(directory), []);
});
