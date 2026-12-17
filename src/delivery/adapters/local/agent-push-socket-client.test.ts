import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AgentPushResult,
  AgentPushSocketClient,
} from "./agent-push-socket-client.js";
import { PushBundleProtocol } from "./push-bundle-protocol.js";

const Proposal = {
  repositoryId: 42,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
};
const Bytes = Buffer.from([0, 1, 2, 255]);

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function withSocket(
  handler: Handler,
  run: (path: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "air-client-"));
  const path = join(root, "push.sock");
  const server = createServer(handler);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    await run(path);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

describe("AgentPushSocketClient", () => {
  it("fails closed with no listener, empty or oversized bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "air-client-absent-"));
    try {
      const client = new AgentPushSocketClient(join(root, "absent.sock"), 500);
      assert.equal(
        await client.publish(Proposal, Bytes),
        AgentPushResult.Uncertain,
      );
      assert.equal(
        await client.publish(Proposal, Buffer.alloc(0)),
        AgentPushResult.Rejected,
      );
      const oversized = Buffer.alloc(PushBundleProtocol.MaxBundleBytes + 1);
      assert.equal(
        await client.publish(Proposal, oversized),
        AgentPushResult.Rejected,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sends only exact metadata and binary bytes over the socket", async () => {
    const seen: Buffer[] = [];
    await withSocket(
      (req, res) => {
        assert.equal(req.url, PushBundleProtocol.Path);
        assert.equal(req.method, PushBundleProtocol.Method);
        const mediaType = req.headers["content-type"];
        assert.equal(mediaType, PushBundleProtocol.MediaType);
        assert.equal(req.headers.authorization, undefined);
        const metadata = req.headers[PushBundleProtocol.MetadataHeader];
        assert.deepEqual(JSON.parse(String(metadata)), Proposal);
        req.on("data", (chunk: Buffer) => seen.push(chunk));
        req.once("end", () => {
          res.writeHead(204);
          res.end();
        });
      },
      async (path) => {
        const client = new AgentPushSocketClient(path);
        const input = { ...Proposal, token: "ignored", authorized: true };
        const outcome = await client.publish(input, Bytes);
        assert.equal(outcome, AgentPushResult.Published);
        assert.deepEqual(Buffer.concat(seen), Bytes);
      },
    );
  });

  it("maps denial, busy and ambiguous results without any retry", async () => {
    const codes = [403, 429, 503, 500];
    const calls: number[] = [];
    await withSocket(
      (req, res) => {
        const code = codes[calls.length];
        calls.push(code);
        req.resume();
        req.once("end", () => {
          res.writeHead(code);
          res.end();
        });
      },
      async (path) => {
        const client = new AgentPushSocketClient(path);
        for (const result of [
          AgentPushResult.Rejected,
          AgentPushResult.Busy,
          AgentPushResult.Uncertain,
          AgentPushResult.Uncertain,
        ]) {
          assert.equal(await client.publish(Proposal, Bytes), result);
        }
        assert.deepEqual(calls, codes);
      },
    );
  });

  it("returns an uncertain outcome on a timed out response", async () => {
    const calls: string[] = [];
    await withSocket(
      (req) => {
        calls.push("received");
        req.resume();
      },
      async (path) => {
        const client = new AgentPushSocketClient(path, 1000);
        const result = await client.publish(Proposal, Bytes);
        assert.equal(result, AgentPushResult.Uncertain);
        assert.deepEqual(calls, ["received"]);
      },
    );
  });
});
