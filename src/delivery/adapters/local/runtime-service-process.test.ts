import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeServiceProcess } from "./runtime-service-process.js";

async function fixture(body: string) {
  const cwd = await mkdtemp(join(tmpdir(), "air-service-"));
  const entry = join(cwd, "worker.cjs");
  await writeFile(entry, body);
  return { cwd, entry };
}

test("starts a real child with only explicit environment and waits for graceful exit", async () => {
  const files = await fixture(`
    if (process.env.ROLE_TOKEN !== "synthetic" || process.env.PATH || process.env.NODE_OPTIONS || process.execArgv.length) process.exit(2);
    process.on("SIGTERM", () => process.exit(0));
    process.send("air-runtime-ready");
    setInterval(() => {}, 100);
  `);
  const service = new RuntimeServiceProcess({
    ...files,
    args: [],
    env: { ROLE_TOKEN: "synthetic" },
  });
  try {
    await service.ready;
    await service.stop();
    await service.exited;
  } finally {
    await service.stop();
    await rm(files.cwd, { recursive: true, force: true });
  }
});

test("rejects early exit without treating it as readiness", async () => {
  const files = await fixture("process.exit(1)");
  const service = new RuntimeServiceProcess({ ...files, args: [], env: {} });
  try {
    await assert.rejects(service.ready, /readiness unconfirmed/);
    await service.exited;
    await assert.rejects(service.stop(), /stop unconfirmed/);
  } finally {
    await rm(files.cwd, { recursive: true, force: true });
  }
});

test("unknown messages are not readiness; timeout permits graceful stop", async () => {
  const files = await fixture(`
    process.on("SIGTERM", () => process.exit(0));
    process.send({ ready: true });
    setInterval(() => {}, 100);
  `);
  const service = new RuntimeServiceProcess({
    ...files,
    args: [],
    env: {},
    readyTimeoutMs: 1_000,
  });
  try {
    await assert.rejects(service.ready, /readiness unconfirmed/);
    await service.stop();
  } finally {
    await service.stop();
    await rm(files.cwd, { recursive: true, force: true });
  }
});

test("stop timeout does not force-kill a child", async () => {
  const files = await fixture(`
    process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
    process.send("air-runtime-ready");
    setInterval(() => {}, 100);
  `);
  const service = new RuntimeServiceProcess({
    ...files,
    args: [],
    env: {},
    stopTimeoutMs: 30,
  });
  try {
    await service.ready;
    let exited = false;
    void service.exited.then(() => {
      exited = true;
    });
    await assert.rejects(service.stop(), /stop unconfirmed/);
    assert.equal(exited, false);
    await service.exited;
  } finally {
    await rm(files.cwd, { recursive: true, force: true });
  }
});

test("unexpected zero exit cannot establish graceful stop", async () => {
  const files = await fixture(
    'process.send("air-runtime-ready"); setTimeout(() => process.exit(0), 20);',
  );
  const service = new RuntimeServiceProcess({ ...files, args: [], env: {} });
  try {
    await service.ready;
    await service.exited;
    await assert.rejects(service.stop(), /stop unconfirmed/);
  } finally {
    await rm(files.cwd, { recursive: true, force: true });
  }
});

test("failed termination handler cannot establish clean stop", async () => {
  const files = await fixture(`
    process.on("SIGTERM", () => process.exit(2));
    process.send("air-runtime-ready");
    setInterval(() => {}, 100);
  `);
  const service = new RuntimeServiceProcess({ ...files, args: [], env: {} });
  try {
    await service.ready;
    await assert.rejects(service.stop(), /stop unconfirmed/);
    await service.exited;
  } finally {
    await rm(files.cwd, { recursive: true, force: true });
  }
});
