import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { GitHubAppPullRequestTokenIssuer } from "../adapters/github/github-app-installation-token-issuer.js";
import { PullRequestProvisionStatus } from "../adapters/github/github-issue-pull-request-provisioner.js";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import {
  readPullRequestProvisionArgs,
  readPullRequestProvisionConfig,
  runPullRequestProvision,
} from "./trusted-pull-request-provision-cli.js";

const Base = "a".repeat(40);
const Head = "b".repeat(40);
const Now = 1_800_000_000_000;
const Key = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const env = {
  AIR_REPOSITORY: "fixture/project",
  AIR_PR_REPOSITORY_ID: "42",
  AIR_PR_APP_ID: "1",
  AIR_PR_APP_INSTALLATION_ID: "2",
  AIR_PR_APP_PRIVATE_KEY_PEM: Key,
};
const input = { issue: 7, expectedHead: Head, expectedBase: Base };
const profile = { contents: "read", issues: "read", pull_requests: "write" };
const valid = {
  token: "pr-token",
  expires_at: new Date(Now + 3_600_000).toISOString(),
  repositories: [{ id: 42 }],
  permissions: { ...profile, metadata: "read" },
};

function response(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function issuer(payload: unknown) {
  return new GitHubAppPullRequestTokenIssuer({
    repositoryId: 42,
    appId: 1,
    installationId: 2,
    privateKeyPem: Key,
    now: () => Now,
    request: async () => response(payload, 201),
  });
}

describe("trusted pull request provision CLI", () => {
  it("requires dedicated scope and exact HEAD and base SHA", () => {
    const config = readPullRequestProvisionConfig(env);

    assert.equal(config.repositoryId, 42);
    assert.deepEqual(readPullRequestProvisionArgs(["7", Head, Base]), input);
    for (const name of Object.keys(env))
      assert.throws(() =>
        readPullRequestProvisionConfig({ ...env, [name]: "" }),
      );
    for (const argv of [
      [],
      ["0", Head, Base],
      ["01", Head, Base],
      ["7", "main", Base],
      ["7", Head, Head],
      ["7", Head, Base, "main"],
    ])
      assert.throws(() => readPullRequestProvisionArgs(argv));
  });

  it("refuses keys and tokens from other trust boundaries", () => {
    for (const name of [
      "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
      "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
      "AIR_AGENT_CHECKOUT_TOKEN",
      "AIR_OPERATOR_SIGNING_KEY",
      "AIR_AGENT_SIGNING_KEY",
      "AIR_AGENT_TOKEN",
      "AIR_PUSH_READ_TOKEN",
      "GH_TOKEN",
    ])
      assert.throws(
        () => readPullRequestProvisionConfig({ ...env, [name]: "fixture" }),
        /PR provisioner must not hold/,
      );
  });

  it("accepts only the fixed PR permission profile", async () => {
    assert.equal((await issuer(valid).issuePullRequest(42))?.token, "pr-token");
    for (const permissions of [
      { ...profile, contents: "write" },
      { ...profile, issues: "write" },
      { ...profile, pull_requests: "read" },
      { ...profile, workflows: "write" },
      { contents: "read", pull_requests: "write" },
      { ...profile, metadata: "write" },
    ])
      assert.equal(
        await issuer({ ...valid, permissions }).issuePullRequest(42),
        null,
      );
  });

  it("rejects incorrect scope, expiry and malformed tokens", async () => {
    for (const payload of [
      { ...valid, repositories: [{ id: 43 }] },
      { ...valid, repositories: [{ id: 42 }, { id: 43 }] },
      { ...valid, expires_at: new Date(Now).toISOString() },
      { ...valid, expires_at: new Date(Now + 3_661_000).toISOString() },
      { ...valid, token: "unsafe\nvalue" },
    ])
      assert.equal(await issuer(payload).issuePullRequest(42), null);
    assert.equal(await issuer(valid).issuePullRequest(43), null);
  });

  it("uses a scoped token and only the create-PR mutation", async () => {
    const calls: Array<{ url: string; init: Parameters<HttpRequest>[1] }> = [];
    const pull = {
      number: 10,
      state: "open",
      head: { ref: "air/issue-7", sha: Head, repo: { id: 42 } },
      base: { ref: "main", sha: Base, repo: { id: 42 } },
    };
    let created = false;
    const request: HttpRequest = async (url, init) => {
      calls.push({ url, init });
      const path = new URL(url).pathname;
      if (path === "/app/installations/2/access_tokens")
        return response(valid, 201);
      assert.equal(init.headers.Authorization, "Bearer pr-token");
      if (path === "/repos/fixture/project")
        return response({ id: 42, default_branch: "main" });
      if (path.endsWith("/issues/7"))
        return response({ number: 7, state: "open" });
      if (path.endsWith("/git/ref/heads/main"))
        return response({
          ref: "refs/heads/main",
          object: { type: "commit", sha: Base },
        });
      if (path.endsWith("/git/ref/heads/air/issue-7"))
        return response({
          ref: "refs/heads/air/issue-7",
          object: { type: "commit", sha: Head },
        });
      if (url.includes("/pulls?")) return response(created ? [pull] : []);
      if (path.endsWith("/pulls/10")) return response(pull);
      if (path.endsWith("/pulls")) {
        created = true;
        return response(pull, 201);
      }
      throw new Error("Unexpected request");
    };

    const result = await runPullRequestProvision(
      readPullRequestProvisionConfig(env),
      input,
      { request, now: () => Now },
    );

    assert.deepEqual(result, {
      status: PullRequestProvisionStatus.Created,
      number: 10,
    });
    const mutations = calls.filter((call) => call.init.method !== "GET");
    assert.equal(mutations.length, 2);
    assert.deepEqual(JSON.parse(mutations[0].init.body ?? ""), {
      repository_ids: [42],
      permissions: profile,
    });
    assert.equal(
      mutations[1].url,
      "https://api.github.com/repos/fixture/project/pulls",
    );
    assert.equal(mutations[1].init.method, "POST");
  });
});
