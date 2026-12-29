import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentTokenPullRequestIssuer } from "./agent-token-pull-request-issuer.js";

test("issues the agent token for the requested repository, briefly", async () => {
  // Arrange
  const issuer = new AgentTokenPullRequestIssuer("agent-token", () => 1_000);

  // Act
  const credential = await issuer.issuePullRequest(42);

  // Assert
  assert.deepEqual(credential, {
    token: "agent-token",
    repositoryId: 42,
    expiresAt: 601_000,
  });
});

test("refuses an empty token", () => {
  // Act
  const create = () => new AgentTokenPullRequestIssuer("  ");

  // Assert
  assert.throws(create, /Agent token required/);
});
