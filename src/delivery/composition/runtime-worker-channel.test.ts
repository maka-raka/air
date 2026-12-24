import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RuntimeServiceProcess } from "../adapters/local/runtime-service-process.js";
import {
  ContainedFlag,
  RuntimeWorkerChannel,
} from "./runtime-worker-channel.js";
import { RuntimeRole } from "../application/supervise-runtime.js";

test("supervised worker refuses invocation without parent IPC", () => {
  assert.throws(
    () => new RuntimeWorkerChannel(RuntimeRole.Queue, ["--supervised"]),
    /parent IPC/,
  );
});

test("real worker reports readiness and handles termination without inherited env", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "air-worker-"));
  const entry = join(cwd, "worker.mjs");
  const channelUrl = new URL("./runtime-worker-channel.js", import.meta.url)
    .href;
  await writeFile(
    entry,
    `
    import { RuntimeWorkerChannel } from ${JSON.stringify(channelUrl)};
    const channel = new RuntimeWorkerChannel("poller", process.argv.slice(2));
    if (!channel.supervised || channel.args.length || channel.repositoryId !== 42 || process.env.NODE_OPTIONS) process.exit(1);
    await channel.run(async () => {
      channel.ready();
      await new Promise(resolve => {
        const timer = setInterval(() => {}, 100);
        channel.signal.addEventListener("abort", () => { clearInterval(timer); resolve(); });
      });
    });
  `,
  );
  const worker = new RuntimeServiceProcess({
    entry,
    cwd,
    args: ["--supervised"],
    env: { AIR_MANAGED_REPOSITORY_ID: "42" },
    readyTimeoutMs: 5_000,
    stopTimeoutMs: 5_000,
  });
  try {
    await worker.ready;
    await worker.stop();
    await worker.exited;
  } finally {
    await worker.stop();
    await rm(cwd, { recursive: true, force: true });
  }
});

async function containedPaths(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-contained-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "secrets"));
  return { root, ready: join(root, "ready"), secrets: join(root, "secrets") };
}

test("contained worker merges secrets, marks readiness and stops on SIGTERM", async (t) => {
  // Arrange
  const paths = await containedPaths(t);
  await writeFile(join(paths.secrets, "AIR_PUSH_READ_TOKEN"), "token");
  const entry = join(paths.root, "worker.mjs");
  const channelUrl = new URL("./runtime-worker-channel.js", import.meta.url)
    .href;
  await writeFile(
    entry,
    `
    import { RuntimeWorkerChannel } from ${JSON.stringify(channelUrl)};
    const paths = { ready: ${JSON.stringify(paths.ready)}, secrets: ${JSON.stringify(paths.secrets)} };
    const channel = new RuntimeWorkerChannel("push", process.argv.slice(2), paths);
    if (!channel.contained || !channel.managed || channel.args.length || channel.repositoryId !== 42) process.exit(2);
    await channel.run(async () => {
      const env = await channel.environment();
      if (env.AIR_PUSH_READ_TOKEN !== "token" || process.env.AIR_PUSH_READ_TOKEN) process.exit(3);
      channel.ready();
      process.stdout.write("ready\\n");
      const timer = setInterval(() => {}, 100);
      await new Promise((resolve) => channel.signal.addEventListener("abort", resolve));
      clearInterval(timer);
    });
  `,
  );

  // Act
  const child = spawn(process.execPath, [entry, ContainedFlag], {
    env: { AIR_MANAGED_REPOSITORY_ID: "42" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(child.stdout, "data");
  const marker = await stat(paths.ready);
  child.kill("SIGTERM");
  const [code, signal] = await once(child, "exit");

  // Assert
  assert.equal(marker.mode & 0o777, 0o600);
  assert.deepEqual([code, signal], [0, null]);
});

test("contained worker refuses a stale readiness marker", async (t) => {
  // Arrange
  const paths = await containedPaths(t);
  await writeFile(paths.ready, "");

  // Act
  const start = () =>
    new RuntimeWorkerChannel(RuntimeRole.Push, [ContainedFlag], paths);

  // Assert
  assert.throws(start, /stale readiness marker/);
});

test("contained worker requires the verified repository ID", async (t) => {
  // Arrange
  const paths = await containedPaths(t);
  const previous = process.env.AIR_MANAGED_REPOSITORY_ID;
  delete process.env.AIR_MANAGED_REPOSITORY_ID;
  t.after(() => {
    if (previous !== undefined)
      process.env.AIR_MANAGED_REPOSITORY_ID = previous;
  });

  // Act
  const start = () =>
    new RuntimeWorkerChannel(RuntimeRole.Push, [ContainedFlag], paths);

  // Assert
  assert.throws(start, /verified repository ID/);
});

test("contained worker refuses a secret that is also in the environment", async (t) => {
  // Arrange
  const paths = await containedPaths(t);
  await writeFile(join(paths.secrets, "AIR_PUSH_READ_TOKEN"), "token");
  const saved = {
    id: process.env.AIR_MANAGED_REPOSITORY_ID,
    token: process.env.AIR_PUSH_READ_TOKEN,
    umask: process.umask(),
  };
  t.after(() => {
    process.umask(saved.umask);
    restore("AIR_MANAGED_REPOSITORY_ID", saved.id);
    restore("AIR_PUSH_READ_TOKEN", saved.token);
  });
  process.env.AIR_MANAGED_REPOSITORY_ID = "42";
  process.env.AIR_PUSH_READ_TOKEN = "other";
  const channel = new RuntimeWorkerChannel(
    RuntimeRole.Push,
    [ContainedFlag],
    paths,
  );

  // Act
  const reading = channel.environment();

  // Assert
  await assert.rejects(reading, /also set in the environment/);
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
