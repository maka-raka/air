import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DiagnoseRuntime,
  RuntimeCheck,
  RuntimeCheckStatus,
  type RuntimeDiagnosticPort,
} from "./diagnose-runtime.js";

const input = { path: "manifest", commit: "a".repeat(40), directory: "/roles" };
const lock = {
  schemaVersion: 1 as const,
  project: { name: "air-test", repository: "fixture/project" },
  release: {
    release: "v1.2.3",
    commit: input.commit,
    runtime: "runtime",
    agent: "agent",
  },
};
const host = { home: "/operator" };
const roles = { repositoryId: 42 };

function fixture(failures: readonly RuntimeCheck[] = []) {
  const seen: RuntimeCheck[] = [];
  const run = <T>(check: RuntimeCheck, value: T): T => {
    seen.push(check);
    if (failures.includes(check)) throw new Error("synthetic private detail");
    return value;
  };
  const ports: RuntimeDiagnosticPort<typeof host, typeof roles> = {
    host: async () => run(RuntimeCheck.Host, host),
    release: async (args) => {
      assert.deepEqual(args, input);
      return run(RuntimeCheck.Release, lock);
    },
    roles: async (args, actual, actualHost) => {
      assert.deepEqual([args, actual, actualHost], [input, lock, host]);
      return run(RuntimeCheck.Roles, roles);
    },
    state: async (actual, actualHost) => {
      assert.deepEqual([actual, actualHost], [roles, host]);
      run(RuntimeCheck.State, undefined);
    },
    images: async (actualLock, actual, actualHost) => {
      assert.deepEqual([actualLock, actual, actualHost], [lock, roles, host]);
      run(RuntimeCheck.Images, undefined);
    },
    inventory: async (actual, actualHost) => {
      assert.deepEqual([actual, actualHost], [roles, host]);
      run(RuntimeCheck.Inventory, undefined);
    },
  };
  return { diagnose: new DiagnoseRuntime(ports), seen };
}

test("reports verified prerequisites in order", async () => {
  const { diagnose, seen } = fixture();
  const result = await diagnose.run(input);
  assert.deepEqual(seen, Object.values(RuntimeCheck));
  assert.deepEqual(
    result,
    seen.map((check) => ({ check, status: RuntimeCheckStatus.Pass })),
  );
});

test("refuses to execute dependent probes after host, release, or role failure", async () => {
  const checks = Object.values(RuntimeCheck);
  for (const failure of [
    RuntimeCheck.Host,
    RuntimeCheck.Release,
    RuntimeCheck.Roles,
  ]) {
    const { diagnose, seen } = fixture([failure]);
    const result = await diagnose.run(input);
    const index = checks.indexOf(failure);
    assert.deepEqual(seen, checks.slice(0, index + 1));
    assert.equal(result[index]?.status, RuntimeCheckStatus.Fail);
    assert.ok(
      result
        .slice(index + 1)
        .every(({ status }) => status === RuntimeCheckStatus.Skipped),
    );
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
});

test("reports independent local failures without hiding inventory", async () => {
  const { diagnose, seen } = fixture([RuntimeCheck.State, RuntimeCheck.Images]);
  const result = await diagnose.run(input);
  assert.deepEqual(seen, Object.values(RuntimeCheck));
  assert.deepEqual(
    result
      .filter(({ status }) => status === RuntimeCheckStatus.Fail)
      .map(({ check }) => check),
    [RuntimeCheck.State, RuntimeCheck.Images],
  );
  assert.equal(result.at(-1)?.status, RuntimeCheckStatus.Pass);
});
