import assert from "node:assert/strict";
import { test } from "node:test";
import { CheckRuntimeStart } from "./check-runtime-start.js";

const lock = {
  schemaVersion: 1 as const,
  project: { name: "air-test", repository: "fixture/project" },
  release: {
    release: "v1.2.3",
    commit: "a".repeat(40),
    runtime: "runtime",
    agent: "agent",
  },
};
const settings = {
  repository: "fixture/project",
  repositoryId: 42,
  dockerSocket: "/socket",
  egressNetwork: "network",
  egressProxy: "proxy",
};
test("checks release, role files and host in order without starting services", async () => {
  const seen: string[] = [];
  const check = new CheckRuntimeStart(
    async () => {
      seen.push("release");
      return lock;
    },
    async () => {
      seen.push("roles");
      return settings;
    },
    async (actual, host) => {
      seen.push("host");
      assert.deepEqual(actual, lock);
      assert.deepEqual(host, settings);
    },
  );
  await check.run("manifest", lock.release.commit, "roles");
  assert.deepEqual(seen, ["release", "roles", "host"]);
});
test("refuses invalid role configuration before host operations", async () => {
  const check = new CheckRuntimeStart(
    async () => lock,
    async () => {
      throw new Error("role mismatch");
    },
    async () => assert.fail("host must not be checked"),
  );
  await assert.rejects(
    check.run("manifest", lock.release.commit, "roles"),
    /role mismatch/,
  );
});
