import assert from "node:assert/strict";
import { test } from "node:test";
import { PrepareRuntimeRoles } from "./prepare-runtime-roles.js";

test("prepares only a local project hint, without requiring release evidence", async () => {
  const calls: unknown[] = [];
  const setup = new PrepareRuntimeRoles(
    {
      identify: async () => ({
        name: "fixture",
        repository: "example/project",
      }),
    },
    {
      create: async (directory, repository) => {
        calls.push([directory, repository]);
      },
    },
  );
  await setup.run("/private/new");
  assert.deepEqual(calls, [["/private/new", "example/project"]]);
});

test("refuses an unidentified checkout before creating files", async () => {
  const setup = new PrepareRuntimeRoles(
    {
      identify: async () => {
        throw new Error("unknown checkout");
      },
    },
    { create: async () => assert.fail("unexpected filesystem change") },
  );
  await assert.rejects(setup.run("/private/new"), /unknown checkout/);
});
