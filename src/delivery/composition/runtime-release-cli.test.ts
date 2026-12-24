import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyRuntimeRelease } from "./runtime-release-cli.js";

test("rejects missing or unexpected arguments before reading configuration", async () => {
  for (const args of [
    [],
    ["verify"],
    ["verify", "manifest"],
    ["start", "manifest", "sha"],
    ["verify", "manifest", "sha", "extra"],
  ]) {
    await assert.rejects(
      verifyRuntimeRelease(args),
      /Usage: air docker verify/,
    );
  }
});
