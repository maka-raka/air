import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { AgentCommandSocketClient } from "../adapters/local/agent-command-socket-client.js";
import { AgentCommandProtocol } from "../adapters/local/agent-command-protocol.js";
import { BrokerSocketIdentityClient } from "../adapters/local/broker-socket-identity-client.js";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";
import { TrustedAgentCommandSocketServer } from "./trusted-agent-command-socket-server.js";

async function withDirectory(run: (directory: string) => Promise<void>) {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "air-agent-command-")),
  );
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("trusted agent command socket", () => {
  it("exposes only the configured issue identity without dispatching", async () => {
    await withDirectory(async (directory) => {
      const identity = {
        kind: BrokerKind.Command,
        repositoryId: 42,
        issue: 7,
      };
      const server = new TrustedAgentCommandSocketServer(
        directory,
        { execute: async () => assert.fail("Identity must not dispatch") },
        identity,
      );
      await server.start();
      try {
        const client = new BrokerSocketIdentityClient();
        await client.verify(server.socketPath, identity);
        await assert.rejects(
          client.verify(server.socketPath, { ...identity, issue: 8 }),
          /mismatched/,
        );
      } finally {
        await server.stop();
      }
    });
  });

  it("sends one command from a credential-free agent CLI", async () => {
    await withDirectory(async (directory) => {
      const calls: unknown[] = [];
      const server = new TrustedAgentCommandSocketServer(directory, {
        execute: async (argv) => {
          calls.push(argv);
          return { text: "would pass: build", exitCode: 0 };
        },
      });
      await server.start();
      try {
        assert.equal((await lstat(server.socketPath)).mode & 0o777, 0o600);
        // Broker mode must never load a repository-provided .env.
        const envFile = join(directory, ".env.air");
        await writeFile(envFile, "AIR_AGENT_TOKEN=unsafe\n");
        await chmod(envFile, 0o644);
        const run = promisify(execFile);
        const { stdout } = await run(
          process.execPath,
          [
            fileURLToPath(new URL("./agent-cli.js", import.meta.url)),
            "gate",
            "42",
            "--check",
          ],
          {
            cwd: directory,
            env: { AIR_AGENT_COMMAND_SOCKET: server.socketPath },
          },
        );
        assert.equal(stdout.trim(), "would pass: build");
        assert.deepEqual(calls, [["gate", "42", "--check"]]);
      } finally {
        await server.stop();
      }
    });
  });

  it("does not expose internal exceptions or retry an unavailable command", async () => {
    await withDirectory(async (directory) => {
      let calls = 0;
      const server = new TrustedAgentCommandSocketServer(directory, {
        execute: async () => {
          calls++;
          throw new Error("private-token");
        },
      });
      await server.start();
      try {
        const client = new AgentCommandSocketClient(server.socketPath);
        const attempt = client.execute(["start", "42"]);
        await assert.rejects(attempt, (error: Error) => {
          assert.match(error.message, /outcome uncertain/);
          assert.doesNotMatch(error.message, /private-token/);
          return true;
        });
        assert.equal(calls, 1);
      } finally {
        await server.stop();
      }
    });
  });

  it("rejects a request exceeding the body limit before dispatch", async () => {
    await withDirectory(async (directory) => {
      const calls: unknown[] = [];
      const server = new TrustedAgentCommandSocketServer(directory, {
        execute: async (argv) => {
          calls.push(argv);
          return null;
        },
      });
      await server.start();
      try {
        const code = await new Promise<number>((resolve, reject) => {
          const outgoing = request(
            {
              socketPath: server.socketPath,
              method: AgentCommandProtocol.Method,
              path: AgentCommandProtocol.Path,
              headers: {
                "Content-Type": AgentCommandProtocol.MediaType,
                "Content-Length": AgentCommandProtocol.MaxRequestBytes + 1,
              },
            },
            (response) => {
              response.resume();
              response.once("end", () => resolve(response.statusCode ?? 0));
            },
          );
          outgoing.once("error", reject);
          outgoing.end();
        });
        assert.equal(code, 413);
        assert.deepEqual(calls, []);
      } finally {
        await server.stop();
      }
    });
  });

  it("serializes commands and refuses a concurrent request", async () => {
    await withDirectory(async (directory) => {
      const entered = deferred();
      const release = deferred();
      const calls: unknown[] = [];
      const server = new TrustedAgentCommandSocketServer(directory, {
        execute: async (argv) => {
          calls.push(argv);
          entered.resolve();
          await release.promise;
          return { text: "ok", exitCode: 0 };
        },
      });
      await server.start();
      const client = new AgentCommandSocketClient(server.socketPath);
      const first = client.execute(["start", "42"]);
      try {
        await Promise.race([entered.promise, first]);
        const second = client.execute(["gate", "42"]);
        await assert.rejects(second, /outcome uncertain/);
        assert.deepEqual(calls, [["start", "42"]]);
        release.resolve();
        assert.deepEqual(await first, { text: "ok", exitCode: 0 });
      } finally {
        release.resolve();
        await Promise.allSettled([first]);
        await server.stop();
      }
    });
  });

  it("refuses an unsafe socket directory", async () => {
    await withDirectory(async (directory) => {
      await chmod(directory, 0o755);
      const server = new TrustedAgentCommandSocketServer(directory, {
        execute: async () => null,
      });
      await assert.rejects(server.start(), /must be private/);
    });
  });

  it("fails closed when the trusted command socket is absent", async () => {
    await withDirectory(async (directory) => {
      const socket = join(directory, "absent.sock");
      const client = new AgentCommandSocketClient(socket);
      const attempt = client.execute(["start", "42"]);
      await assert.rejects(attempt, /outcome uncertain/);
    });
  });
});
