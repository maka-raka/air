import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimePilotPaths } from "./runtime-pilot-paths.js";

test("requires private canonical external state and empty broker roots", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-pilot-")));
  try {
    const checkout = join(root, "project");
    const state = join(root, "trusted");
    const socket = join(root, "socket");
    for (const path of [checkout, state, socket])
      await mkdir(path, { mode: 0o700 });
    const checkpoint = join(state, "checkpoint.json");
    const paths = new RuntimePilotPaths(checkout);
    await paths.verify([state], [socket], [checkpoint]);
    await assert.rejects(
      paths.verify([state], [], [checkpoint, checkpoint]),
      /distinct/,
    );
    await assert.rejects(
      paths.verify([state], [socket], [join(socket, "audit")]),
      /overlaps/,
    );
    await writeFile(checkpoint, "synthetic", { mode: 0o600 });
    await paths.verify([state], [socket], [checkpoint]);
    await writeFile(join(socket, "stale"), "");
    await assert.rejects(
      paths.verify([state], [socket], [checkpoint]),
      /retained state/,
    );
    await assert.rejects(paths.verify([checkout], [], []), /outside/);
    const alias = join(root, "alias");
    await symlink(state, alias);
    await assert.rejects(paths.verify([alias], [], []), /canonical/);
    await writeFile(join(state, "public"), "x", { mode: 0o644 });
    await assert.rejects(
      paths.verify([state], [], [join(state, "public")]),
      /private/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
