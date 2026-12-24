import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { StatusCodes } from "http-status-codes";
import { chmod, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  RuntimeAction,
  RuntimeControl,
} from "../../application/runtime-control.js";
import { FileRuntimeOwnership } from "./file-runtime-ownership.js";
import { RuntimeControlChannel } from "./runtime-control-channel.js";

test("private control is scoped to active ownership, repository and checkout", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "air-ctl-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ownership = new FileRuntimeOwnership(home, 42);
  assert.equal(await ownership.hasOwnership(), false);
  const lease = await ownership.acquire();
  assert.equal(await ownership.hasOwnership(), true);
  const channel = new RuntimeControlChannel(
    ownership.controlPath(),
    42,
    "/trusted/project",
  );
  let stopped = false;
  await channel.open(
    new RuntimeControl(() => {
      stopped = true;
    }),
  );
  try {
    assert.match(
      await channel.execute(RuntimeAction.Status),
      /phase=admission/,
    );
    const wrong = new RuntimeControlChannel(
      ownership.controlPath(),
      42,
      "/other/project",
    );
    await assert.rejects(
      wrong.execute(RuntimeAction.Down),
      /control unavailable/,
    );
    const other = new RuntimeControlChannel(
      ownership.controlPath(),
      43,
      "/trusted/project",
    );
    await assert.rejects(
      other.execute(RuntimeAction.Down),
      /control unavailable/,
    );
    const scope = createHash("sha256").update("/trusted/project").digest("hex");
    const downPath = "/v1/42/" + scope + "/down";
    assert.equal(
      await rawRequest(ownership.controlPath(), downPath, "GET"),
      StatusCodes.NOT_FOUND,
    );
    assert.equal(
      await rawRequest(ownership.controlPath(), downPath, "POST", "x"),
      StatusCodes.BAD_REQUEST,
    );
    await chmod(ownership.controlPath(), 0o666);
    await assert.rejects(
      channel.execute(RuntimeAction.Down),
      /control unavailable/,
    );
    await chmod(ownership.controlPath(), 0o600);
    assert.equal(stopped, false);
    await channel.execute(RuntimeAction.Down);
    assert.equal(stopped, true);
    assert.match(await channel.execute(RuntimeAction.Logs), /phase=stopping/);
  } finally {
    await channel.close();
  }
  // Crash/retained ownership is not reported as an active service.
  assert.equal(await ownership.hasOwnership(), true);
  await assert.rejects(
    channel.execute(RuntimeAction.Status),
    /control unavailable/,
  );
  await lease.release();
  assert.equal(await ownership.hasOwnership(), false);
});

test("control refuses an unsafe endpoint without modifying it", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "air-ctl-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ownership = new FileRuntimeOwnership(home, 42);
  const lease = await ownership.acquire();
  const path = ownership.controlPath();
  await symlink(join(home, "missing"), path);
  const channel = new RuntimeControlChannel(path, 42, "/trusted/project");
  await assert.rejects(
    channel.execute(RuntimeAction.Down),
    /control unavailable/,
  );
  await assert.rejects(
    channel.open(new RuntimeControl(() => assert.fail("unexpected stop"))),
  );
  await rm(path);
  await lease.release();
});

function rawRequest(
  socketPath: string,
  path: string,
  method: string,
  body = "",
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: { "content-length": Buffer.byteLength(body) },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
