import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { StatusCodes } from "http-status-codes";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CommandBrokerControlClient } from "../adapters/local/command-broker-control.js";
import { TrustedCommandBrokerControlServer } from "./trusted-command-broker-control-server.js";
import { TrustedCommandBrokerLifecycle } from "./trusted-command-broker-lifecycle.js";
import { BrokerSocketIdentityClient } from "../adapters/local/broker-socket-identity-client.js";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";

const attempt = "00000000-0000-4000-8000-000000000001";
const nextAttempt = "00000000-0000-4000-8000-000000000002";

function send(
  socketPath: string,
  path: string,
  method = "POST",
  body = "",
): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        socketPath,
        path,
        method,
        headers: { "Content-Length": Buffer.byteLength(body) },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      },
    );
    call.once("error", reject);
    call.end(body);
  });
}

async function reconcile(
  client: CommandBrokerControlClient,
  retained: readonly number[],
): Promise<void> {
  const snapshot = randomUUID();
  await client.beginReconciliation(snapshot);
  await client.reconcile(snapshot, retained);
}

describe("trusted broker management transport", () => {
  it("provisions a private issue listener and reuses it without adopting stale state", async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "air-control-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "cmd");
    const control = join(base, "ctl");
    await mkdir(root, { mode: 0o700 });
    await mkdir(control, { mode: 0o700 });
    const manager = new TrustedCommandBrokerLifecycle(
      root,
      42,
      async () => assert.fail("no command expected"),
      1,
    );
    const server = new TrustedCommandBrokerControlServer(control, 42, manager);
    await server.start();
    try {
      const client = new CommandBrokerControlClient(control, 42);
      assert.equal((await lstat(server.socketPath)).mode & 0o777, 0o600);
      await assert.rejects(
        new CommandBrokerControlClient(control, 43).ensure(7, attempt),
        /refused/,
      );
      await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
      await client.ensure(7, attempt);
      await client.ensure(7, attempt);
      await new BrokerSocketIdentityClient().verify(
        join(root, "issue-7", "commands.sock"),
        { kind: BrokerKind.Command, repositoryId: 42, issue: 7 },
      );
      await assert.rejects(client.ensure(8, attempt), /refused/);
      await assert.rejects(lstat(join(root, "issue-8")), { code: "ENOENT" });
      await chmod(server.socketPath, 0o666);
      await assert.rejects(client.ensure(7, attempt), /private/);
    } finally {
      await server.stop();
      await manager.stopAll();
    }
    await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
  });

  it("rejects wrong methods, malformed paths, bodies and concurrent management requests", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "air-control-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const calls: number[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const server = new TrustedCommandBrokerControlServer(root, 42, {
      sealForDrain: () => assert.fail("unexpected seal"),
      ensure: async (issue) => {
        calls.push(issue);
        entered();
        await gate;
        return "fixture";
      },
      confirm: () => assert.fail("unexpected confirmation"),
      beginReconciliation: () => assert.fail("unexpected snapshot"),
      reconcile: async () => assert.fail("unexpected reconciliation"),
    });
    await server.start();
    try {
      assert.equal(
        await send(server.socketPath, `/v2/ensure/42/7/${attempt}`, "GET"),
        StatusCodes.METHOD_NOT_ALLOWED,
      );
      assert.equal(
        await send(server.socketPath, `/v2/ensure/42/007/${attempt}`),
        StatusCodes.NOT_FOUND,
      );
      assert.equal(
        await send(
          server.socketPath,
          `/v2/ensure/42/7/${attempt}`,
          "POST",
          "body",
        ),
        StatusCodes.BAD_REQUEST,
      );
      assert.equal(
        await send(
          server.socketPath,
          `/v2/ensure/42/9007199254740992/${attempt}`,
        ),
        StatusCodes.FORBIDDEN,
      );
      assert.deepEqual(calls, []);
      const first = send(server.socketPath, `/v2/ensure/42/7/${attempt}`);
      await started;
      assert.equal(
        await send(server.socketPath, `/v2/ensure/42/8/${attempt}`),
        StatusCodes.TOO_MANY_REQUESTS,
      );
      release();
      assert.equal(await first, StatusCodes.NO_CONTENT);
      assert.deepEqual(calls, [7]);
    } finally {
      release();
      await server.stop();
    }
  });

  it("retires only confirmed absent brokers, preserving pending, uncertain and stale directories", async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "air-control-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "cmd");
    const control = join(base, "ctl");
    await mkdir(root, { mode: 0o700 });
    await mkdir(control, { mode: 0o700 });
    await mkdir(join(root, "issue-99"), { mode: 0o700 });
    const manager = new TrustedCommandBrokerLifecycle(
      root,
      42,
      async () => assert.fail("unexpected command"),
      3,
    );
    const server = new TrustedCommandBrokerControlServer(control, 42, manager);
    await server.start();
    try {
      const client = new CommandBrokerControlClient(control, 42);
      await client.ensure(7, attempt);
      await client.confirm(7, attempt);
      await client.ensure(8, attempt);
      await client.ensure(9, attempt);
      await client.ensure(9, nextAttempt);
      await assert.rejects(client.confirm(9, attempt), /refused/);
      await client.confirm(9, nextAttempt);
      await reconcile(client, [7]);
      assert.ok((await lstat(join(root, "issue-7"))).isDirectory());
      await assert.rejects(client.ensure(10, attempt), /refused/);
      await client.beginReconciliation(attempt);
      for (const body of ["", "null", "[7,7]", '["7"]', "[0]", "[1.5]"]) {
        assert.equal(
          await send(
            server.socketPath,
            `/v2/reconcile/42/${attempt}`,
            "POST",
            body,
          ),
          StatusCodes.SERVICE_UNAVAILABLE,
        );
      }
      assert.ok((await lstat(join(root, "issue-7"))).isDirectory());
      assert.equal(
        await send(
          server.socketPath,
          `/v2/reconcile/43/${attempt}`,
          "POST",
          "[]",
        ),
        StatusCodes.FORBIDDEN,
      );
      await reconcile(client, []);
      await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
      for (const issue of [8, 9, 99])
        assert.ok((await lstat(join(root, `issue-${issue}`))).isDirectory());
      await client.ensure(10, attempt);
      await client.confirm(10, attempt);
      const stale = randomUUID();
      await client.beginReconciliation(stale);
      await client.ensure(10, nextAttempt);
      await assert.rejects(client.reconcile(stale, []), /refused/);
      await assert.rejects(client.confirm(10, attempt), /refused/);
      await reconcile(client, []);
      assert.ok((await lstat(join(root, "issue-10"))).isDirectory());
      const beforeConfirm = randomUUID();
      await client.beginReconciliation(beforeConfirm);
      await client.confirm(10, nextAttempt);
      await assert.rejects(client.reconcile(beforeConfirm, []), /refused/);
      assert.ok((await lstat(join(root, "issue-10"))).isDirectory());
      await reconcile(client, []);
      await assert.rejects(lstat(join(root, "issue-10")), { code: "ENOENT" });
    } finally {
      await server.stop();
      await manager.stopAll();
    }
  });

  it("seals confirmed provisioning while retaining listeners for drain", async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "air-seal-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "cmd");
    const control = join(base, "ctl");
    await mkdir(root, { mode: 0o700 });
    await mkdir(control, { mode: 0o700 });
    const manager = new TrustedCommandBrokerLifecycle(root, 42, async () =>
      assert.fail("unexpected command"),
    );
    const server = new TrustedCommandBrokerControlServer(control, 42, manager);
    await server.start();
    try {
      const client = new CommandBrokerControlClient(control, 42);
      await client.ensure(7, attempt);
      await client.confirm(7, attempt);
      assert.equal(
        await send(server.socketPath, "/v2/seal/43"),
        StatusCodes.FORBIDDEN,
      );
      assert.equal(
        await send(server.socketPath, "/v2/seal/42", "POST", "body"),
        StatusCodes.BAD_REQUEST,
      );
      await client.sealForDrain();
      await client.sealForDrain();
      await assert.rejects(client.ensure(8, attempt), /refused/);
      await assert.rejects(client.beginReconciliation(attempt), /refused/);
      await new BrokerSocketIdentityClient().verify(
        join(root, "issue-7", "commands.sock"),
        {
          kind: BrokerKind.Command,
          repositoryId: 42,
          issue: 7,
        },
      );
    } finally {
      await server.stop();
      await manager.stopAll();
    }
  });

  it("sealing refuses pending launches and prevents further provisioning", async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "air-seal-")));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "cmd");
    const control = join(base, "ctl");
    await mkdir(root, { mode: 0o700 });
    await mkdir(control, { mode: 0o700 });
    const manager = new TrustedCommandBrokerLifecycle(root, 42, async () =>
      assert.fail("unexpected command"),
    );
    const server = new TrustedCommandBrokerControlServer(control, 42, manager);
    await server.start();
    try {
      const client = new CommandBrokerControlClient(control, 42);
      await client.ensure(7, attempt);
      await assert.rejects(client.sealForDrain(), /refused/);
      await assert.rejects(client.ensure(8, attempt), /refused/);
      await assert.rejects(client.confirm(7, attempt), /refused/);
      assert.ok((await lstat(join(root, "issue-7"))).isDirectory());
    } finally {
      await server.stop();
      await manager.stopAll();
    }
  });

  it("refuses nonprivate control directories", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "air-control-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    await chmod(root, 0o755);
    const server = new TrustedCommandBrokerControlServer(root, 42, {
      sealForDrain: () => assert.fail("unexpected seal"),
      ensure: async () => assert.fail("no provisioning expected"),
      confirm: () => assert.fail("unexpected confirmation"),
      beginReconciliation: () => assert.fail("unexpected snapshot"),
      reconcile: async () => assert.fail("unexpected reconciliation"),
    });
    await assert.rejects(server.start(), /private/);
    await assert.rejects(
      new CommandBrokerControlClient(root, 42).ensure(7, attempt),
      /private/,
    );
  });
});
