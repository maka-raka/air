import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileRuntimeOwnership } from "./file-runtime-ownership.js";

async function home() {
  return realpath(await mkdtemp(join(tmpdir(), "air-owner-")));
}

test("one owner per repository across instances; another repo can run", async () => {
  const root = await home();
  try {
    const first = new FileRuntimeOwnership(root, 42);
    const second = new FileRuntimeOwnership(root, 42);
    const other = new FileRuntimeOwnership(root, 43);
    const lease = await first.acquire();
    await assert.rejects(second.acquire(), /ownership unavailable/);
    const separate = await other.acquire();
    await separate.release();
    await lease.release();
    const replacement = await second.acquire();
    await replacement.release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent claims permit exactly one; no automatic takeover", async () => {
  const root = await home();
  try {
    const results = await Promise.allSettled([
      new FileRuntimeOwnership(root, 42).acquire(),
      new FileRuntimeOwnership(root, 42).acquire(),
    ]);
    assert.equal(
      results.filter((result) => result.status === "fulfilled").length,
      1,
    );
    await assert.rejects(
      new FileRuntimeOwnership(root, 42).acquire(),
      /ownership unavailable/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a symlink root, public root and replaced lock", async () => {
  const root = await home();
  try {
    const own = new FileRuntimeOwnership(root, 42);
    const registry = join(root, ".air-managed-runtime");
    const target = join(root, "other");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, registry);
    await assert.rejects(own.acquire(), /canonical/);
    await rm(registry);
    await mkdir(registry, { mode: 0o755 });
    await assert.rejects(own.acquire(), /private/);
    await chmod(registry, 0o700);
    const lease = await own.acquire();
    const lock = join(registry, "42");
    // Keep the original inode alive, so the replacement cannot reuse it.
    const { rename } = await import("node:fs/promises");
    await rename(lock, join(registry, "old"));
    await mkdir(lock, { mode: 0o700 });
    await assert.rejects(lease.release(), /ownership changed/);
    await assert.rejects(own.acquire(), /ownership unavailable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stages in the persistent private root, never the per-run lock", async () => {
  // Arrange
  const root = await home();
  const ownership = new FileRuntimeOwnership(root, 42);
  try {
    // Act
    const lease = await ownership.acquire();
    await lease.release();

    // Assert
    const staging = ownership.stagingDirectory();
    assert.equal(staging, join(root, ".air-managed-runtime"));
    assert.notEqual(staging, join(ownership.controlPath(), ".."));
    assert.equal((await stat(staging)).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
