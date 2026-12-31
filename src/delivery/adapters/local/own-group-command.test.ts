import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { runBytesInOwnGroup, runInOwnGroup } from "./own-group-command.js";

const Options = { env: { PATH: "/usr/bin:/bin" }, maxBytes: 1024 } as const;

function groupOf(pid: number): string {
  return execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
    encoding: "utf8",
  }).trim();
}

test("resolves with the command's standard output", async () => {
  // Act
  const output = await runInOwnGroup("sh", ["-c", "printf ok"], Options);

  // Assert
  assert.equal(output, "ok");
});

test("runs the command outside the caller's process group", async () => {
  // Arrange
  const callerGroup = groupOf(process.pid);

  // Act
  const childGroup = (
    await runInOwnGroup("sh", ["-c", "ps -o pgid= -p $$"], Options)
  ).trim();

  // Assert
  assert.notEqual(childGroup, callerGroup);
});

test("rejects a nonzero exit", async () => {
  // Act
  const result = runInOwnGroup("sh", ["-c", "exit 3"], Options);

  // Assert
  await assert.rejects(result, /Command failed/);
});

test("rejects and stops a command that exceeds its timeout", async () => {
  // Act
  const result = runInOwnGroup("sh", ["-c", "sleep 5"], {
    ...Options,
    timeoutMs: 50,
  });

  // Assert
  await assert.rejects(result, /timed out/);
});

test("rejects output beyond the limit", async () => {
  // Act
  const result = runInOwnGroup("sh", ["-c", "head -c 4096 /dev/zero"], {
    ...Options,
    maxBytes: 16,
  });

  // Assert
  await assert.rejects(result, /Output too large/);
});

test("passes input to the command and keeps its exact output bytes", async () => {
  // Arrange
  const input = Buffer.from([0, 1, 2, 255]);

  // Act
  const output = await runBytesInOwnGroup("cat", [], { ...Options, input });

  // Assert
  assert.deepEqual(output, input);
});
