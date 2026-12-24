import assert from "node:assert/strict";
import { test } from "node:test";
import { SetupResult, SetupRuntime } from "./setup-runtime.js";
import type { RuntimeLock, RuntimeProjectStore } from "./setup-runtime.js";

const project = { name: "air-test", repository: "owner/example" };
const commit = "a".repeat(40);
const release = {
  release: "v1.2.3",
  commit,
  runtime: "runtime",
  agent: "agent",
};
class Store implements RuntimeProjectStore {
  readonly writes: RuntimeLock[] = [];
  async identify() {
    return project;
  }
  async save(lock: RuntimeLock) {
    this.writes.push(lock);
    return SetupResult.Created;
  }
}

test("only persists after verification of the requested installed release", async () => {
  const store = new Store();
  const verifier = {
    async run(path: string, version: string, sha: string) {
      assert.deepEqual([path, version, sha], ["manifest", "1.2.3", commit]);
      return release;
    },
  };
  assert.equal(
    await new SetupRuntime(verifier, store).run("manifest", "1.2.3", commit),
    SetupResult.Created,
  );
  assert.deepEqual(store.writes, [{ schemaVersion: 1, project, release }]);
});

test("failed verification does not touch runtime storage", async () => {
  const store = new Store();
  const verifier = {
    async run(): Promise<never> {
      throw new Error("verification refused");
    },
  };
  await assert.rejects(
    new SetupRuntime(verifier, store).run("manifest", "1.2.3", commit),
    /verification refused/,
  );
  assert.deepEqual(store.writes, []);
});

test("prepare returns the same verified lock handed to project storage", async () => {
  const store = new Store();
  const setup = new SetupRuntime({ run: async () => release }, store);
  const result = await setup.prepare("manifest", "1.2.3", commit);
  assert.equal(result.result, SetupResult.Created);
  assert.equal(result.lock, store.writes[0]);
});
