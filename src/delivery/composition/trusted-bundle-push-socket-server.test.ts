import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
} from "node:fs/promises";
import { request, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { MaxPushBundleBytes } from "../adapters/local/trusted-bundle-ingress.js";
import {
  BrokerFailure,
  type BrokerDecision,
} from "../adapters/local/trusted-push-broker.js";
import type { PushRequest } from "../adapters/github/trusted-push-broker.js";
import { BrokerSocketIdentityClient } from "../adapters/local/broker-socket-identity-client.js";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";
import { TrustedBundlePushSocketServer } from "./trusted-bundle-push-socket-server.js";

const Proposal = {
  repositoryId: 42,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
};
const Body = Buffer.from([0, 1, 2, 3, 255]);

class Fixture {
  readonly socketDirectory: string;
  readonly ingressDirectory: string;
  readonly server: TrustedBundlePushSocketServer;
  readonly calls: PushRequest[] = [];
  decision: BrokerDecision = { allowed: true };
  gate?: Promise<void>;
  entered?: () => void;

  constructor(readonly root: string) {
    this.socketDirectory = join(root, "socket");
    this.ingressDirectory = join(root, "ingress");
    this.server = new TrustedBundlePushSocketServer(
      {
        socketDirectory: this.socketDirectory,
        ingressDirectory: this.ingressDirectory,
        repositoryId: 42,
      },
      { publish: (input) => this.publish(input) },
    );
  }

  async setup() {
    await mkdir(this.socketDirectory, { mode: 0o700 });
    await mkdir(this.ingressDirectory, { mode: 0o700 });
    await this.server.start();
  }

  async publish(input: { bundlePath: string; proposal: PushRequest }) {
    const { bundlePath, proposal } = input;
    assert.equal(dirname(dirname(bundlePath)), this.ingressDirectory);
    const info = await lstat(bundlePath);
    assert.ok(info.isFile());
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal(info.nlink, 1);
    assert.deepEqual(await readFile(bundlePath), Body);
    this.calls.push(proposal);
    this.entered?.();
    await this.gate;
    return this.decision;
  }

  async send(
    proposal: unknown = Proposal,
    headers: OutgoingHttpHeaders = {},
    method = "POST",
  ): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.server.socketPath,
          path: "/v1/push",
          method,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": Body.length,
            "X-Air-Proposal": JSON.stringify(proposal),
            ...headers,
          },
        },
        (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode));
        },
      );
      outgoing.once("error", reject);
      outgoing.write(Body.subarray(0, 2));
      outgoing.end(Body.subarray(2));
    });
  }

  async staged() {
    return readdir(this.ingressDirectory);
  }

  async dispose() {
    await this.server.stop();
    await rm(this.root, { recursive: true, force: true });
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const fixture = new Fixture(await mkdtemp(join(tmpdir(), "air-ingress-")));
  try {
    await fixture.setup();
    await run(fixture);
  } finally {
    await fixture.dispose();
  }
}

describe("TrustedBundlePushSocketServer", () => {
  it("reports repository identity without staging or publishing", async () =>
    withFixture(async (f) => {
      const client = new BrokerSocketIdentityClient();
      const identity = { kind: BrokerKind.Push, repositoryId: 42 };
      await client.verify(f.server.socketPath, identity);
      await assert.rejects(
        client.verify(f.server.socketPath, { ...identity, repositoryId: 43 }),
        /mismatched/,
      );
      assert.deepEqual(f.calls, []);
      assert.deepEqual(await f.staged(), []);
    }));

  it("spools binary bytes privately and cleans up", async () =>
    withFixture(async (f) => {
      const info = await lstat(f.server.socketPath);
      assert.ok(info.isSocket());
      assert.equal(info.mode & 0o777, 0o600);
      assert.equal(await f.send(), 204);
      assert.deepEqual(f.calls, [Proposal]);
      assert.deepEqual(await f.staged(), []);
    }));

  it("rejects forged evidence, host paths and invalid identity", async () =>
    withFixture(async (f) => {
      for (const proposal of [
        { ...Proposal, bundlePath: "/etc/passwd" },
        { ...Proposal, authorized: true },
        { ...Proposal, changedPaths: [] },
        { ...Proposal, token: "fixture" },
        { ...Proposal, repositoryId: 43 },
        { ...Proposal, ref: "refs/heads/main" },
        { ...Proposal, newHead: Proposal.expectedHead },
      ]) {
        assert.equal(await f.send(proposal), 400);
      }
      assert.deepEqual(f.calls, []);
      assert.deepEqual(await f.staged(), []);
    }));

  it("rejects oversized and malformed protocol headers", async () =>
    withFixture(async (f) => {
      assert.equal(
        await f.send(Proposal, { "Content-Length": MaxPushBundleBytes + 1 }),
        413,
      );
      assert.equal(
        await f.send(Proposal, { "Content-Type": "text/plain" }),
        415,
      );
      assert.equal(
        await f.send(Proposal, { "X-Air-Proposal": "{broken" }),
        400,
      );
      const duplicate = [JSON.stringify(Proposal), JSON.stringify(Proposal)];
      assert.equal(
        await f.send(Proposal, { "X-Air-Proposal": duplicate }),
        400,
      );
      assert.equal(await f.send(Proposal, {}, "PUT"), 405);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(await f.staged(), []);
    }));

  it("denies requests with a nonprivate ingress root", async () =>
    withFixture(async (f) => {
      await chmod(f.ingressDirectory, 0o755);
      try {
        assert.equal(await f.send(), 503);
        assert.deepEqual(f.calls, []);
        assert.deepEqual(await f.staged(), []);
      } finally {
        await chmod(f.ingressDirectory, 0o700);
      }
    }));

  it("maps denial and ambiguous publication to generic statuses", async () =>
    withFixture(async (f) => {
      f.decision = {
        allowed: false,
        reason: BrokerFailure.EvidenceUnavailable,
      };
      assert.equal(await f.send(), 403);
      f.decision = {
        allowed: false,
        reason: BrokerFailure.PublicationFailed,
      };
      assert.equal(await f.send(), 503);
      assert.deepEqual(await f.staged(), []);
    }));

  it("bounds concurrent requests without a second publication", async () =>
    withFixture(async (f) => {
      let release = () => {};
      f.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        f.entered = resolve;
      });
      const first = f.send();
      try {
        await entered;
        assert.equal(await f.send(), 429);
        assert.equal(f.calls.length, 1);
      } finally {
        release();
        assert.equal(await first, 204);
      }
      assert.deepEqual(await f.staged(), []);
    }));

  it("refuses an insecure listener directory before binding", async () => {
    const fixture = new Fixture(await mkdtemp(join(tmpdir(), "air-ingress-")));
    try {
      await mkdir(fixture.socketDirectory, { mode: 0o755 });
      await assert.rejects(fixture.server.start(), /not private/);
    } finally {
      await fixture.dispose();
    }
  });
});
