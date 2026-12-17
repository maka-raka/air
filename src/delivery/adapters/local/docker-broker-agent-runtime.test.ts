import assert from "node:assert/strict";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DockerBrokerAgentRuntime,
  type BrokerAgentDockerOptions,
} from "./docker-broker-agent-runtime.js";

const now = 1_800_000_000_000;
const options: BrokerAgentDockerOptions = {
  composeFile: "/trusted/compose.broker-only.yaml",
  dockerSocket: "/var/run/docker.sock",
  pushSocket: "/trusted/push.sock",
  commandSocket: "/trusted/commands.sock",
  repository: "fixture/project",
  login: "agent",
  repositoryId: 42,
  anthropicApiKey: "model-key",
  claudeOAuthToken: "",
  path: "/usr/bin",
  home: "/trusted/home",
};
const checkout = {
  token: "read-only-fixture",
  repositoryId: 42,
  expiresAt: now + 60_000,
};
const verify = async () => {};

type Call = { args: readonly string[]; env: NodeJS.ProcessEnv };

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

describe("DockerBrokerAgentRuntime", () => {
  it("passes an exact environment and no secret arguments", async () => {
    const calls: Call[] = [];
    const sockets: string[] = [];
    const runtime = new DockerBrokerAgentRuntime(
      options,
      async (args, env) => {
        calls.push({ args, env });
      },
      async (path) => {
        sockets.push(path);
      },
      () => now,
    );

    await runtime.start(7, checkout);

    assert.deepEqual(sockets, [options.pushSocket, options.commandSocket]);
    assert.deepEqual(calls, [
      {
        args: [
          "--host",
          "unix:///var/run/docker.sock",
          "compose",
          "--env-file",
          "/dev/null",
          "--file",
          options.composeFile,
          "--project-name",
          "air-broker-only",
          "run",
          "--detach",
          "--no-deps",
          "broker-agent",
          "7",
        ],
        env: {
          PATH: options.path,
          HOME: options.home,
          AIR_REPOSITORY: options.repository,
          AIR_AGENT_LOGIN: options.login,
          AIR_AGENT_CHECKOUT_TOKEN: checkout.token,
          AIR_AGENT_CHECKOUT_EXPIRES_AT: "1800000060",
          AIR_PUSH_REPOSITORY_ID: "42",
          AIR_PUSH_SOCKET_HOST: options.pushSocket,
          AIR_AGENT_COMMAND_SOCKET_HOST: options.commandSocket,
          ANTHROPIC_API_KEY: "model-key",
          CLAUDE_CODE_OAUTH_TOKEN: "",
        },
      },
    ]);
  });

  it("rejects invalid credentials, issue and sockets", async () => {
    const unexpected = async () => {
      assert.fail("Docker must not start");
    };
    const runtime = new DockerBrokerAgentRuntime(
      options,
      unexpected,
      verify,
      () => now,
    );

    await assert.rejects(runtime.start(0, checkout), /Invalid issue/);
    await assert.rejects(
      runtime.start(7, { ...checkout, repositoryId: 43 }),
      /repository mismatch/,
    );
    await assert.rejects(
      runtime.start(7, { ...checkout, expiresAt: now }),
      /expires too soon/,
    );
    await assert.rejects(
      runtime.start(7, { ...checkout, expiresAt: now + 3_661_000 }),
      /Invalid checkout credential/,
    );
    const shared = new DockerBrokerAgentRuntime(
      { ...options, commandSocket: options.pushSocket },
      unexpected,
      verify,
      () => now,
    );
    await assert.rejects(shared.start(7, checkout), /Distinct sockets/);
    const absent = new DockerBrokerAgentRuntime(
      options,
      unexpected,
      async () => {
        throw new Error("Absent socket");
      },
      () => now,
    );
    await assert.rejects(absent.start(7, checkout), /Absent socket/);
  });

  it("redacts Docker errors containing tokens", async () => {
    const runtime = new DockerBrokerAgentRuntime(
      options,
      async () => {
        throw new Error(checkout.token);
      },
      verify,
      () => now,
    );

    await assert.rejects(runtime.start(7, checkout), {
      message: "Broker-only Docker launch failed",
    });
  });

  it("requires actual private reachable Unix sockets", async () => {
    const directory = await mkdtemp(join(tmpdir(), "air-broker-agent-"));
    const paths = [join(directory, "push"), join(directory, "command")];
    const servers = paths.map(() => createServer((socket) => socket.end()));
    try {
      for (const [index, server] of servers.entries()) {
        await listen(server, paths[index]);
      }
      await Promise.all(paths.map((path) => chmod(path, 0o600)));
      const runtime = new DockerBrokerAgentRuntime(
        { ...options, pushSocket: paths[0], commandSocket: paths[1] },
        async () => {},
      );

      await runtime.verifyTransport();
      await chmod(paths[1], 0o666);

      await assert.rejects(runtime.verifyTransport(), /must be private/);
    } finally {
      for (const server of servers) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await rm(directory, { recursive: true, force: true });
    }
  });
});
