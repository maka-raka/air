import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  readBrokerAgentIssue,
  readBrokerAgentLaunchConfig,
} from "./trusted-broker-agent-cli.js";

const env = {
  AIR_BROKER_EGRESS_NETWORK: "air-egress",
  AIR_BROKER_EGRESS_PROXY: "http://172.30.42.2:3128",
  AIR_REPOSITORY: "fixture/project",
  AIR_AGENT_LOGIN: "air-agent",
  AIR_CHECKOUT_REPOSITORY_ID: "42",
  AIR_CHECKOUT_APP_ID: "1",
  AIR_CHECKOUT_APP_INSTALLATION_ID: "2",
  AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "private-checkout-fixture",
  AIR_PUSH_SOCKET_HOST: "/trusted/push.sock",
  AIR_AGENT_COMMAND_SOCKET_HOST: "/trusted/commands.sock",
  ANTHROPIC_API_KEY: "model-key",
  PATH: "/usr/bin",
  HOME: "/trusted/home",
};

describe("trusted broker-only launch config", () => {
  it("keeps issuer secrets outside Docker runtime options", () => {
    const config = readBrokerAgentLaunchConfig(env);

    assert.equal(
      config.checkout.privateKeyPem,
      env.AIR_CHECKOUT_APP_PRIVATE_KEY_PEM,
    );
    assert.equal(config.docker.repositoryId, 42);
    assert.equal(config.docker.repository, env.AIR_REPOSITORY);
    assert.ok(
      !JSON.stringify(config.docker).includes("private-checkout-fixture"),
    );
  });

  it("rejects legacy credentials and a pre-supplied checkout token", () => {
    for (const name of [
      "AIR_AGENT_TOKEN",
      "AIR_AGENT_SIGNING_KEY",
      "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
      "AIR_AGENT_CHECKOUT_TOKEN",
    ]) {
      assert.throws(
        () => readBrokerAgentLaunchConfig({ ...env, [name]: "fixture" }),
        /Checkout issuer must not hold/,
      );
    }
    assert.throws(
      () => readBrokerAgentLaunchConfig({ ...env, GH_TOKEN: "fixture" }),
      /Unexpected GitHub credential/,
    );
  });

  it("rejects partial configuration and noncanonical socket paths", () => {
    assert.throws(() =>
      readBrokerAgentLaunchConfig({
        ...env,
        AIR_AGENT_COMMAND_SOCKET_HOST: "",
      }),
    );
    assert.throws(() =>
      readBrokerAgentLaunchConfig({ ...env, AIR_PUSH_SOCKET_HOST: "relative" }),
    );
    assert.throws(() =>
      readBrokerAgentLaunchConfig({
        ...env,
        AIR_BROKER_DOCKER_SOCKET: "tcp://remote",
      }),
    );
    assert.throws(() =>
      readBrokerAgentLaunchConfig({ ...env, ANTHROPIC_API_KEY: "" }),
    );
  });

  it("accepts only one canonical positive issue", () => {
    assert.equal(readBrokerAgentIssue(["42"]), 42);
    for (const argv of [[], ["0"], ["01"], ["1e2"], ["1", "--finish"]])
      assert.throws(() => readBrokerAgentIssue(argv));
  });
});
