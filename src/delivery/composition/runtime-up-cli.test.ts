import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRuntimeUp } from "./runtime-up-cli.js";

test("refuses an implicit start or malformed preflight arguments", async () => {
  for (const args of [
    [],
    ["--check"],
    ["--check", "manifest", "main", "/roles"],
    ["--check", "manifest", "a".repeat(40), "/roles", "extra"],
  ]) {
    await assert.rejects(checkRuntimeUp(args), /Usage: air up --check/);
  }
});
