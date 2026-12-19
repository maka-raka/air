import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FileLaunchQueueOwnership } from "./file-launch-queue-ownership.js";

describe("FileLaunchQueueOwnership", () => {
  it("excludes a concurrent round even for the same owner", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "air-ownership-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const first = new FileLaunchQueueOwnership(directory, "legacy");
    const second = new FileLaunchQueueOwnership(directory, "legacy");
    await first.run(async () => {
      await assert.rejects(
        second.run(async () => assert.fail("concurrent execution")),
        { code: "EEXIST" },
      );
    });
    assert.equal(await second.run(async () => 42), 42);
  });

  it("persists the mode and repository after a round", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "air-ownership-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const first = new FileLaunchQueueOwnership(directory, "broker-only:42");
    await first.run(async () => undefined);

    for (const owner of ["legacy", "broker-only:43"])
      await assert.rejects(
        new FileLaunchQueueOwnership(directory, owner).run(async () =>
          assert.fail("foreign execution"),
        ),
        /belongs to another launcher/,
      );
    await first.run(async () => undefined);
  });

  it("releases the round lock after an ordinary failure", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "air-ownership-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const owner = new FileLaunchQueueOwnership(directory, "legacy");
    await assert.rejects(
      owner.run(async () => {
        throw new Error("round failed");
      }),
      /round failed/,
    );
    assert.equal(await owner.run(async () => 7), 7);
  });

  it("never steals a lock left by a crashed process", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "air-ownership-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(join(directory, ".launcher-round.lock"));
    const owner = new FileLaunchQueueOwnership(directory, "legacy");

    await assert.rejects(
      owner.run(async () => assert.fail("stale lock bypass")),
      { code: "EEXIST" },
    );
  });

  it("refuses incomplete owner metadata", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "air-ownership-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, ".launcher-owner"), "");
    const owner = new FileLaunchQueueOwnership(directory, "legacy");

    await assert.rejects(
      owner.run(async () => assert.fail("invalid owner bypass")),
      /belongs to another launcher/,
    );
  });
});
