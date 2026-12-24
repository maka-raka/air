import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dockerRuntimeCommand,
  setupRuntime,
  readRoleSetupArgs,
  verifyRuntimeRelease,
} from "./runtime-release-cli.js";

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

test("plan rejects incorrect arguments before verifying", async () => {
  for (const args of [
    ["plan"],
    ["plan", "manifest"],
    ["plan", "manifest", "sha", "extra"],
  ]) {
    await assert.rejects(dockerRuntimeCommand(args), /Usage: air docker plan/);
  }
});

test("role scaffold requires exactly one explicit, absolute, normalized new path", async () => {
  for (const args of [
    ["--roles"],
    ["--roles", "relative"],
    ["--roles", "/home/operator/../roles"],
    ["--roles", "/roles", "--force"],
    ["manifest", "--roles"],
  ])
    await assert.rejects(setupRuntime(args), /Usage: air setup --roles/);
  assert.equal(
    readRoleSetupArgs(["--roles", "/home/operator/air-roles"]),
    "/home/operator/air-roles",
  );
});
