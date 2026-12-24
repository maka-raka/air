import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeAction } from "../application/runtime-control.js";
import { runtimeControlCommand } from "./runtime-control-cli.js";

test("all control commands require exactly one canonical numeric repository ID", async () => {
  for (const action of Object.values(RuntimeAction)) {
    for (const args of [
      [],
      ["0"],
      ["-1"],
      ["042"],
      ["1e2"],
      ["9007199254740992"],
      ["42", "--force"],
    ])
      await assert.rejects(runtimeControlCommand(action, args), /Usage:/);
  }
});
