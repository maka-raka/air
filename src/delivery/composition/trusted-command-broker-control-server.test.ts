import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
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

describe("trusted broker management transport", () => {
  it("provisions a private issue listener and reuses it without adopting stale state", async (t) => {
    const base = await mkdtemp(join(tmpdir(), "air-control-"));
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
        new CommandBrokerControlClient(control, 43).ensure(7),
        /refused/,
      );
      await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
      await client.ensure(7);
      await client.ensure(7);
      await new BrokerSocketIdentityClient().verify(
        join(root, "issue-7", "commands.sock"),
        { kind: BrokerKind.Command, repositoryId: 42, issue: 7 },
      );
      await assert.rejects(client.ensure(8), /refused/);
      await assert.rejects(lstat(join(root, "issue-8")), { code: "ENOENT" });
      await chmod(server.socketPath, 0o666);
      await assert.rejects(client.ensure(7), /private/);
    } finally {
      await server.stop();
      await manager.stopAll();
    }
    await assert.rejects(lstat(join(root, "issue-7")), { code: "ENOENT" });
  });

  it("rejects wrong methods, malformed paths, bodies and concurrent management requests", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "air-control-"));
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
      ensure: async (issue) => {
        calls.push(issue);
        entered();
        await gate;
        return "fixture";
      },
    });
    await server.start();
    try {
      assert.equal(
        await send(server.socketPath, "/v1/ensure/42/7", "GET"),
        StatusCodes.METHOD_NOT_ALLOWED,
      );
      assert.equal(
        await send(server.socketPath, "/v1/ensure/42/007"),
        StatusCodes.NOT_FOUND,
      );
      assert.equal(
        await send(server.socketPath, "/v1/ensure/42/7", "POST", "body"),
        StatusCodes.BAD_REQUEST,
      );
      assert.equal(
        await send(server.socketPath, "/v1/ensure/42/9007199254740992"),
        StatusCodes.FORBIDDEN,
      );
      assert.deepEqual(calls, []);
      const first = send(server.socketPath, "/v1/ensure/42/7");
      await started;
      assert.equal(
        await send(server.socketPath, "/v1/ensure/42/8"),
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

  it("refuses nonprivate control directories", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "air-control-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await chmod(root, 0o755);
    const server = new TrustedCommandBrokerControlServer(root, 42, {
      ensure: async () => assert.fail("no provisioning expected"),
    });
    await assert.rejects(server.start(), /private/);
    await assert.rejects(
      new CommandBrokerControlClient(root, 42).ensure(7),
      /private/,
    );
  });
});
