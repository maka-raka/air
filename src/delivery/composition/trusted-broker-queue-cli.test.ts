import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  readBrokerQueueConfig,
  readManagedQueueArgs,
} from "./trusted-broker-queue-cli.js";

const env = {
  AIR_BROKER_EGRESS_NETWORK: "air-egress",
  AIR_BROKER_EGRESS_PROXY: "http://172.30.42.2:3128",
  AIR_REPOSITORY: "owner/repo",
  AIR_AGENT_LOGIN: "air-bot",
  AIR_CHECKOUT_REPOSITORY_ID: "42",
  AIR_CHECKOUT_APP_ID: "1",
  AIR_CHECKOUT_APP_INSTALLATION_ID: "2",
  AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "fixture",
  AIR_PUSH_SOCKET_HOST: "/srv/push.sock",
  AIR_COMMAND_CONTROL_DIR: "/srv/control",
  AIR_COMMAND_SOCKET_ROOT: "/srv/commands",
  AIR_LAUNCH_DIR: "/srv/queue",
  ANTHROPIC_API_KEY: "fixture",
  PATH: "/usr/bin",
  HOME: "/srv/air",
};

describe("readBrokerQueueConfig", () => {
  it("requires explicit queue and command root", () => {
    const config = readBrokerQueueConfig(env);
    assert.equal(config.launchDir, "/srv/queue");
    assert.equal(config.commandSocketRoot, "/srv/commands");
    assert.equal(config.commandControlDir, "/srv/control");
    assert.equal(config.docker.repositoryId, 42);
    assert.equal(config.maxRunning, 2);
    assert.equal(config.intervalMs, 5_000);
    assert.equal("commandSocket" in config.docker, false);
  });

  it("rejects legacy credentials and fixed command sockets", () => {
    for (const name of [
      "AIR_AGENT_TOKEN",
      "AIR_AGENT_SIGNING_KEY",
      "AIR_PR_APP_PRIVATE_KEY_PEM",
      "GH_TOKEN",
      "AIR_AGENT_COMMAND_SOCKET_HOST",
    ])
      assert.throws(() => readBrokerQueueConfig({ ...env, [name]: "fixture" }));
  });

  it("rejects overlapping command and management directories", () => {
    for (const path of ["/srv/commands", "/srv/commands/control", "/srv"])
      assert.throws(() =>
        readBrokerQueueConfig({ ...env, AIR_COMMAND_CONTROL_DIR: path }),
      );
  });

  it("rejects missing or noncanonical paths", () => {
    for (const name of [
      "AIR_LAUNCH_DIR",
      "AIR_COMMAND_SOCKET_ROOT",
      "AIR_COMMAND_CONTROL_DIR",
    ])
      for (const value of ["", "relative", "/srv/../queue"])
        assert.throws(() => readBrokerQueueConfig({ ...env, [name]: value }));
  });
});

it("requires explicit managed mode and full approved SHA", () => {
  assert.equal(readManagedQueueArgs([]), null);
  const commit = "a".repeat(40);
  assert.deepEqual(
    readManagedQueueArgs(["--managed", "manifest.json", commit]),
    { manifest: "manifest.json", commit },
  );
  for (const args of [
    ["--managed"],
    ["--managed", "manifest.json", "main"],
    ["--managed", "manifest.json", commit, "extra"],
    ["manifest.json", commit],
  ]) {
    assert.throws(() => readManagedQueueArgs(args));
  }
});
