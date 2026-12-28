import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DeliveryPhase } from "../../domain/state-machine.js";
import {
  DockerBrokerAgentRuntime,
  type BrokerAgentDockerOptions,
} from "./docker-broker-agent-runtime.js";

const now = 1_800_000_000_000;
const options: BrokerAgentDockerOptions = {
  composeFile: "/trusted/compose.broker-only.yaml",
  egressNetwork: "air-egress",
  egressProxy: "http://172.30.42.2:3128",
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
      verify,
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
          "--label",
          "air.agent.issue=7",
          "--label",
          "air.agent.broker-repository=42",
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
          AIR_BROKER_EGRESS_NETWORK: options.egressNetwork,
          AIR_BROKER_EGRESS_PROXY: options.egressProxy,
          AIR_PUSH_SOCKET_HOST: options.pushSocket,
          AIR_AGENT_COMMAND_SOCKET_HOST: options.commandSocket,
          AIR_AGENT_ISSUE: "7",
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
      verify,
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
      verify,
    );
    await assert.rejects(shared.start(7, checkout), /Distinct sockets/);
    const absent = new DockerBrokerAgentRuntime(
      options,
      unexpected,
      async () => {
        throw new Error("Absent socket");
      },
      () => now,
      verify,
    );
    await assert.rejects(absent.start(7, checkout), /Absent socket/);
  });

  it("labels queued runs and starts a scoped finisher", async () => {
    const calls: Call[] = [];
    const runtime = new DockerBrokerAgentRuntime(
      options,
      async (args, env) => {
        calls.push({ args, env });
      },
      verify,
      () => now,
      verify,
    );
    const launch = {
      issue: 7,
      phase: DeliveryPhase.Build,
      requestedAt: new Date(now).toISOString(),
    };
    await runtime.startRun(launch, checkout, "claude-opus-5-5");
    await runtime.finishRun({ name: "run-7", issue: 7, exitCode: 1 }, checkout);

    assert.ok(calls[0]?.args.includes("air.agent.phase=build"));
    assert.ok(calls[0]?.args.includes("ANTHROPIC_MODEL=claude-opus-5-5"));
    assert.ok(calls[1]?.args.includes("air.agent.broker-repository=42"));
    assert.ok(calls[1]?.args.includes("air.agent.finishes=run-7"));
    assert.deepEqual(calls[1]?.args.slice(-3), [
      "broker-agent",
      "--finish",
      "7",
    ]);
    await assert.rejects(
      runtime.startRun(launch, checkout, "x --privileged"),
      /Invalid model/,
    );
  });

  it("redacts Docker errors containing tokens", async () => {
    const runtime = new DockerBrokerAgentRuntime(
      options,
      async () => {
        throw new Error(checkout.token);
      },
      verify,
      () => now,
      verify,
    );

    await assert.rejects(runtime.start(7, checkout), {
      message: "Broker-only Docker launch failed",
    });
  });

  it("requires actual private reachable Unix sockets", async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "air-broker-agent-")),
    );
    const paths = [join(directory, "push"), join(directory, "command")];
    const identities = [
      { kind: "push", repositoryId: 42 },
      { kind: "command", repositoryId: 42, issue: 7 },
    ];
    const servers = identities.map((identity) =>
      createServer((_request, response) => {
        response.end(JSON.stringify(identity));
      }),
    );
    try {
      for (const [index, server] of servers.entries()) {
        await listen(server, paths[index]);
      }
      await Promise.all(paths.map((path) => chmod(path, 0o600)));
      const runtime = new DockerBrokerAgentRuntime(
        { ...options, pushSocket: paths[0], commandSocket: paths[1] },
        async () => {},
        undefined,
        Date.now,
        verify,
      );

      await runtime.verifyTransport(7);
      await assert.rejects(runtime.verifyTransport(8), /mismatched/);
      await chmod(paths[1], 0o666);

      await assert.rejects(runtime.verifyTransport(7), /must be private/);
    } finally {
      for (const server of servers) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("broker network preflight", () => {
  it("never launches after network verification fails", async () => {
    const runtime = new DockerBrokerAgentRuntime(
      options,
      async () => assert.fail("unexpected launch"),
      verify,
      () => now,
      async () => {
        throw new Error("unsafe network");
      },
    );
    await assert.rejects(runtime.start(7, checkout), /unsafe network/);
  });
});

it("uses a project-scoped managed plan and forbids implicit pulling", async () => {
  const calls: Call[] = [];
  const managedProject = `air-${"a".repeat(24)}`;
  const runtime = new DockerBrokerAgentRuntime(
    { ...options, managedProject },
    async (args, env) => {
      calls.push({ args, env });
    },
    verify,
    () => now,
    verify,
  );
  await runtime.start(7, checkout);
  const args = calls[0].args;
  assert.equal(args[args.indexOf("--project-name") + 1], managedProject);
  assert.equal(args[args.indexOf("--pull") + 1], "never");
  assert.ok(!args.includes("--build"));
  assert.throws(
    () =>
      new DockerBrokerAgentRuntime({ ...options, managedProject: "untrusted" }),
    /Invalid managed/,
  );
});
