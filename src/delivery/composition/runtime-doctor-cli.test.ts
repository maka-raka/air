import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RuntimeCheck,
  RuntimeCheckStatus,
} from "../application/diagnose-runtime.js";
import {
  readRuntimeDoctorArgs,
  renderRuntimeDoctor,
  runRuntimeDoctor,
} from "./runtime-doctor-cli.js";

const commit = "a".repeat(40);

test("managed doctor requires an explicit manifest, SHA and external absolute role path", async () => {
  for (const args of [
    [],
    ["--runtime"],
    ["--runtime", "manifest", "main", "/roles"],
    ["--runtime", "manifest", commit, "roles"],
    ["--runtime", "manifest", commit, "/roles", "--host-accepted"],
  ]) {
    await assert.rejects(runRuntimeDoctor(args), /Usage: air doctor --runtime/);
  }
  assert.deepEqual(
    readRuntimeDoctorArgs(["--runtime", "manifest", commit, "/roles"]),
    {
      path: "manifest",
      commit,
      directory: "/roles",
    },
  );
});

test("render uses fixed remediation and never presents diagnosis as admission", () => {
  const all = Object.values(RuntimeCheck).map((check) => ({
    check,
    status: RuntimeCheckStatus.Pass,
  }));
  const passed = renderRuntimeDoctor(all);
  assert.equal(passed.failed, false);
  assert.match(passed.text, /Local runtime diagnostics passed/);
  assert.match(passed.text, /still require admission/);
  const failed = renderRuntimeDoctor(
    all.map((item) =>
      item.check === RuntimeCheck.Roles
        ? { ...item, status: RuntimeCheckStatus.Fail }
        : item,
    ),
  );
  assert.equal(failed.failed, true);
  assert.match(
    failed.text,
    /fail role-configuration: Check the five separate owned 0600 role files/,
  );
  assert.match(failed.text, /diagnostics blocked/);
});
