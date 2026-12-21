import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readTrustedAgentCommandConfig } from "./trusted-agent-command-cli.js";

const environment = {
  AIR_REPOSITORY: "owner/project",
  AIR_AGENT_TOKEN: "fixture",
  AIR_AGENT_SIGNING_KEY: "fixture",
  AIR_OPERATOR_PUBLIC_KEY: "fixture",
  AIR_OPERATOR_LOGIN: "operator",
  AIR_AGENT_LOGIN: "agent",
  AIR_APPROVER_LOGINS: "human",
  AIR_AGENT_COMMAND_REPOSITORY_ID: "123",
  AIR_AGENT_COMMAND_ISSUE: "42",
  AIR_AGENT_COMMAND_SOCKET_DIR: "/private/commands",
  AIR_AUDIT_LOG: "/private/agent-audit.jsonl",
};

describe("trusted agent command configuration", () => {
  it("binds a trusted agent credential to an explicit repository and issue", () => {
    const config = readTrustedAgentCommandConfig(environment);
    assert.equal(config.repositoryId, 123);
    assert.equal(config.issue, 42);
    assert.equal(config.agent.token, "fixture");
    assert.equal(config.agent.auditLog, "/private/agent-audit.jsonl");
  });

  for (const name of [
    "AIR_GITHUB_TOKEN",
    "AIR_OPERATOR_SIGNING_KEY",
    "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
    "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
    "AIR_AGENT_CHECKOUT_TOKEN",
    "AIR_PUSH_READ_TOKEN",
    "AIR_DEMO",
  ])
    it(`refuses ${name}`, () => {
      assert.throws(
        () =>
          readTrustedAgentCommandConfig({ ...environment, [name]: "secret" }),
        /must not hold/,
      );
    });

  for (const name of [
    "AIR_AGENT_COMMAND_REPOSITORY_ID",
    "AIR_AGENT_COMMAND_ISSUE",
    "AIR_AGENT_COMMAND_SOCKET_DIR",
    "AIR_AUDIT_LOG",
  ])
    it(`requires ${name}`, () => {
      assert.throws(() =>
        readTrustedAgentCommandConfig({ ...environment, [name]: "" }),
      );
    });

  it("rejects noncanonical IDs and paths", () => {
    assert.throws(() =>
      readTrustedAgentCommandConfig({
        ...environment,
        AIR_AGENT_COMMAND_ISSUE: "4e1",
      }),
    );
    assert.throws(() =>
      readTrustedAgentCommandConfig({
        ...environment,
        AIR_AGENT_COMMAND_SOCKET_DIR: "commands",
      }),
    );
  });
});

it("requires branch integrity config for lite command broker", () => {
  assert.throws(
    () => readTrustedAgentCommandConfig({ ...environment, AIR_MODE: "lite" }),
    /TRUSTED_HEAD/,
  );
  const config = readTrustedAgentCommandConfig({
    ...environment,
    AIR_MODE: "lite",
    AIR_LITE_TRUSTED_HEAD: "a".repeat(40),
    AIR_LITE_INTEGRITY_FILE: "/private/checkpoint",
  });
  assert.equal(config.integrity?.file, "/private/checkpoint");
});
