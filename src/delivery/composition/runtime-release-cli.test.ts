import assert from "node:assert/strict";
import { test } from "node:test";
import { setupRuntime, verifyRuntimeRelease } from "./runtime-release-cli.js";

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

test("setup refuses malformed arguments before reading configuration", async () => {
  for (const args of [[], ["manifest"], ["manifest", "sha", "extra"]]) {
    await assert.rejects(setupRuntime(args), /Usage: air setup/);
  }
});
