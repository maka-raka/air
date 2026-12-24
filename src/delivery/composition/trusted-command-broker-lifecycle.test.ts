import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentCommandSocketClient } from "../adapters/local/agent-command-socket-client.js";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";
import { BrokerSocketIdentityClient } from "../adapters/local/broker-socket-identity-client.js";
import { TrustedCommandBrokerLifecycle } from "./trusted-command-broker-lifecycle.js";

describe("TrustedCommandBrokerLifecycle", () => {
  it("starts and stops a private issue-scoped broker", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "air-broker-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const calls: unknown[] = [];
    const manager = new TrustedCommandBrokerLifecycle(
      root,
      42,
      async (invocation) => {
        calls.push(invocation);
        return { text: "ok", exitCode: 0 };
      },
    );
    const socket = await manager.start(7);
    try {
      assert.equal(socket, join(root, "issue-7", "commands.sock"));
      assert.equal((await lstat(socket)).mode & 0o777, 0o600);
      await new BrokerSocketIdentityClient().verify(socket, {
        kind: BrokerKind.Command,
        repositoryId: 42,
        issue: 7,
      });
      const client = new AgentCommandSocketClient(socket);
      await assert.rejects(client.execute(["start", "8"]));
      assert.equal(calls.length, 0);
      assert.deepEqual(await client.execute(["start", "7"]), {
        text: "ok",
        exitCode: 0,
      });
      assert.equal(calls.length, 1);
      await assert.rejects(manager.start(7), /already active/);
    } finally {
      await manager.stop(7);
    }
    await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
  });

  it("refuses existing directories and does not adopt them", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "air-broker-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "issue-7"), { mode: 0o700 });
    const manager = new TrustedCommandBrokerLifecycle(root, 42, async () =>
      assert.fail("unexpected command"),
    );
    await assert.rejects(manager.start(7), { code: "EEXIST" });
    await assert.rejects(manager.stop(7), /not owned/);
    assert.ok((await lstat(join(root, "issue-7"))).isDirectory());
  });

  it("refuses unsafe roots before creating an issue directory", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "air-broker-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    await chmod(root, 0o755);
    const manager = new TrustedCommandBrokerLifecycle(root, 42, async () =>
      assert.fail("unexpected command"),
    );
    await assert.rejects(manager.start(7), /must be private/);
    await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
  });

  it("rejects concurrent provisioning of the same issue", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "air-broker-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const manager = new TrustedCommandBrokerLifecycle(root, 42, async () =>
      assert.fail("unexpected command"),
    );
    const first = manager.start(7);
    try {
      await assert.rejects(manager.start(7), /in progress/);
      await first;
    } finally {
      await first;
      await manager.stop(7);
    }
  });
});
