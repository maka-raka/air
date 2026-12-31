import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  MaxReviewBytes,
  QuarantinedReviewRenderer,
} from "./quarantined-review-renderer.js";

const execute = promisify(execFile);
const GitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

async function git(directory: string, ...args: string[]) {
  const { stdout } = await execute("git", ["-C", directory, ...args], {
    env: GitEnv,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

async function commit(directory: string, file: string, content: string) {
  await writeFile(join(directory, file), content);
  await git(directory, "add", "--all");
  await git(directory, "commit", "-m", `change ${file}`);
  return git(directory, "rev-parse", "HEAD");
}

async function withRepository(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "air-review-render-"));
  try {
    await git(directory, "init");
    await git(directory, "config", "user.email", "test@example.invalid");
    await git(directory, "config", "user.name", "Fixture");
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("renders commits, stat and patch for the exact range", async () =>
  withRepository(async (directory) => {
    // Arrange
    const base = await commit(directory, "a.txt", "base\n");
    const head = await commit(directory, "a.txt", "base\nnext\n");

    // Act
    const review = await new QuarantinedReviewRenderer().render(
      join(directory, ".git"),
      base,
      head,
    );

    // Assert
    assert.match(review, new RegExp(`^commit ${head}$`, "m"));
    assert.ok(!review.includes(`commit ${base}`));
    assert.match(review, /^== Stat ==\n a.txt \| 1 \+$/m);
    assert.match(review, /^\+next$/m);
  }));

test("cuts a review at its limit and says so", async () =>
  withRepository(async (directory) => {
    // Arrange
    const base = await commit(directory, "a.txt", "base\n");
    const big = "x".repeat(1024) + "\n";
    const head = await commit(directory, "big.txt", big.repeat(2200));

    // Act
    const review = await new QuarantinedReviewRenderer().render(
      join(directory, ".git"),
      base,
      head,
    );

    // Assert
    assert.ok(Buffer.byteLength(review) <= MaxReviewBytes + 100);
    assert.match(review, /review truncated at 2 MiB; use --export/);
  }));
