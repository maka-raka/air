import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readCommandBrokerServiceConfig } from "./trusted-command-broker-service-cli.js";

const env = {
  AIR_REPOSITORY: "owner/project",
  AIR_AGENT_TOKEN: "fixture",
  AIR_AGENT_SIGNING_KEY: "fixture",
  AIR_OPERATOR_PUBLIC_KEY: "fixture",
  AIR_OPERATOR_LOGIN: "operator",
  AIR_AGENT_LOGIN: "agent",
  AIR_APPROVER_LOGINS: "human",
  AIR_AGENT_COMMAND_REPOSITORY_ID: "42",
  AIR_COMMAND_SOCKET_ROOT: "/private/commands",
  AIR_COMMAND_CONTROL_DIR: "/private/control",
  AIR_AUDIT_LOG: "/private/agent-audit.jsonl",
};

describe("command broker service config", () => {
  it("selects a separate management root and bounds provisioned brokers", () => {
    const config = readCommandBrokerServiceConfig(env);
    assert.equal(config.repositoryId, 42);
    assert.equal(config.commandRoot, "/private/commands");
    assert.equal(config.controlDir, "/private/control");
    assert.equal(config.maxActive, 32);
  });

  it("refuses mixed credentials and fixed issue scope", () => {
    for (const name of [
      "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
      "AIR_OPERATOR_SIGNING_KEY",
      "AIR_AGENT_COMMAND_ISSUE",
      "AIR_AGENT_COMMAND_SOCKET_DIR",
    ])
      assert.throws(() =>
        readCommandBrokerServiceConfig({ ...env, [name]: "fixture" }),
      );
  });

  it("requires separate canonical roots", () => {
    for (const path of [
      "",
      "relative",
      "/private/commands",
      "/private/commands/control",
      "/private",
    ])
      assert.throws(() =>
        readCommandBrokerServiceConfig({
          ...env,
          AIR_COMMAND_CONTROL_DIR: path,
        }),
      );
  });
});
