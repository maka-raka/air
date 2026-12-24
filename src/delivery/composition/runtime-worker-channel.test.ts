import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeServiceProcess } from "../adapters/local/runtime-service-process.js";
import { RuntimeWorkerChannel } from "./runtime-worker-channel.js";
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
