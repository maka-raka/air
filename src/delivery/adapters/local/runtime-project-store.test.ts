import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { SetupResult } from "../../application/setup-runtime.js";
import { LocalRuntimeProjectStore } from "./runtime-project-store.js";

const exec = promisify(execFile);
const release = {
  release: "v1.2.3",
  commit: "a".repeat(40),
  runtime: "runtime",
  agent: "agent",
};

async function fixture(root: string): Promise<LocalRuntimeProjectStore> {
  await exec("git", ["init", "-q"], { cwd: root });
  await exec(
    "git",
    ["remote", "add", "origin", "https://github.com/example/demo.git"],
    { cwd: root },
  );
  return new LocalRuntimeProjectStore(root);
}

test("setup is idempotent, isolated per checkout and does not overwrite drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-setup-"));
  const other = await mkdtemp(join(tmpdir(), "air-setup-"));
  try {
    const store = await fixture(root);
    const project = await store.identify();
    const second = await fixture(other);
    assert.notEqual(project.name, (await second.identify()).name);
    assert.equal(project.repository, "example/demo");
    const lock = { schemaVersion: 1 as const, project, release };
    assert.equal(await store.save(lock), SetupResult.Created);
    const path = join(root, ".air", "runtime.json");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), lock);
    assert.equal(await store.save(lock), SetupResult.Unchanged);
    await writeFile(path, "existing user file");
    await assert.rejects(store.save(lock), /no files overwritten/);
    assert.equal(await readFile(path, "utf8"), "existing user file");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("refuses symlinked state, symlinked lock, and non-root checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-setup-"));
  const outside = await mkdtemp(join(tmpdir(), "air-setup-"));
  try {
    const store = await fixture(root);
    const project = await store.identify();
    const lock = { schemaVersion: 1 as const, project, release };
    const state = join(root, ".air");
    await symlink(outside, state);
    await assert.rejects(store.save(lock), /real directory/);
    await rm(state);
    await mkdir(state, { mode: 0o700 });
    const external = join(outside, "data");
    await writeFile(external, "keep");
    await symlink(external, join(state, "runtime.json"));
    await assert.rejects(store.save(lock));
    assert.equal(await readFile(external, "utf8"), "keep");
    await assert.rejects(
      new LocalRuntimeProjectStore(state).identify(),
      /repository root/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("rejects changed origin and credential-bearing origin URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-setup-"));
  try {
    const store = await fixture(root);
    const project = await store.identify();
    const lock = { schemaVersion: 1 as const, project, release };
    await exec(
      "git",
      ["remote", "set-url", "origin", "https://github.com/example/other.git"],
      { cwd: root },
    );
    await assert.rejects(store.save(lock), /checkout changed/);
    await exec(
      "git",
      [
        "remote",
        "set-url",
        "origin",
        "https://user@example.invalid/example/demo.git",
      ],
      { cwd: root },
    );
    await assert.rejects(store.identify(), /credential-free/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent setup creates only one lock without replacing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-setup-"));
  try {
    const store = await fixture(root);
    const project = await store.identify();
    const lock = { schemaVersion: 1 as const, project, release };
    const results = await Promise.all([store.save(lock), store.save(lock)]);
    assert.deepEqual(
      results.sort(),
      [SetupResult.Created, SetupResult.Unchanged].sort(),
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(root, ".air", "runtime.json"), "utf8")),
      lock,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("planning checks an existing lock without creating or changing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-setup-"));
  try {
    const store = await fixture(root);
    const project = await store.identify();
    const lock = { schemaVersion: 1 as const, project, release };
    await assert.rejects(store.requireMatching(lock));
    await store.save(lock);
    await store.requireMatching(lock);
    const path = join(root, ".air", "runtime.json");
    await writeFile(path, "modified");
    await assert.rejects(store.requireMatching(lock), /no files overwritten/);
    assert.equal(await readFile(path, "utf8"), "modified");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
