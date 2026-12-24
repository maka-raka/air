import assert from "node:assert/strict";
import { test } from "node:test";
import { PlanRuntime } from "./plan-runtime.js";
import type { RuntimeLock } from "./setup-runtime.js";

const project = { name: "air-test", repository: "example/demo" };
const commit = "a".repeat(40);
const release = {
  release: "v1.2.3",
  commit,
  runtime: "runtime",
  agent: "agent",
};
const lock = { schemaVersion: 1, project, release };

test("planning verifies release and requires a matching existing lock", async () => {
  const calls: string[] = [];
  const store = {
    async identify() {
      return project;
    },
    async requireMatching(actual: RuntimeLock) {
      calls.push("match");
      assert.deepEqual(actual, lock);
    },
  };
  const verifier = {
    async run(path: string, version: string, sha: string) {
      calls.push("verify");
      assert.deepEqual([path, version, sha], ["manifest", "1.2.3", commit]);
      return release;
    },
  };
  assert.deepEqual(
    await new PlanRuntime(verifier, store).run("manifest", "1.2.3", commit),
    lock,
  );
  assert.deepEqual(calls, ["verify", "match"]);
});

test("refuses missing or drifted lock even with valid release evidence", async () => {
  const store = {
    async identify() {
      return project;
    },
    async requireMatching() {
      throw new Error("lock mismatch");
    },
  };
  await assert.rejects(
    new PlanRuntime(
      {
        async run() {
          return release;
        },
      },
      store,
    ).run("manifest", "1.2.3", commit),
    /lock mismatch/,
  );
});
