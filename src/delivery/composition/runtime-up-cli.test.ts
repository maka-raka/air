import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRuntimeUp, readPilotArgs } from "./runtime-up-cli.js";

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

test("pilot requires explicit host acceptance and exact approved commit", () => {
  assert.throws(
    () => readPilotArgs(["--pilot", "manifest", "a".repeat(40), "/roles"]),
    /--host-accepted/,
  );
  assert.throws(
    () =>
      readPilotArgs([
        "--pilot",
        "manifest",
        "main",
        "/roles",
        "--host-accepted",
      ]),
    /Usage/,
  );
  assert.deepEqual(
    readPilotArgs([
      "--pilot",
      "manifest",
      "a".repeat(40),
      "/roles",
      "--host-accepted",
    ]),
    {
      path: "manifest",
      commit: "a".repeat(40),
      directory: "/roles",
    },
  );
});
