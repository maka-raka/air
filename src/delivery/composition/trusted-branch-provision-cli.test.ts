import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { BranchProvisionResult } from "../adapters/github/github-issue-branch-provisioner.js";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import {
  readBranchProvisionArgs,
  readBranchProvisionConfig,
  runBranchProvision,
} from "./trusted-branch-provision-cli.js";

const Base = "a".repeat(40);
const Now = 1_800_000_000_000;
const env = {
  AIR_REPOSITORY: "fixture/project",
  AIR_PUSH_REPOSITORY_ID: "42",
  AIR_PUSH_READ_TOKEN: "read-token",
  AIR_GITHUB_APP_ID: "1",
  AIR_GITHUB_APP_INSTALLATION_ID: "2",
  AIR_GITHUB_APP_PRIVATE_KEY_PEM: "private-key",
};

describe("trusted branch provision CLI", () => {
  it("reads explicit scope and an exact issue/base pair", () => {
    const config = readBranchProvisionConfig(env);
    const args = readBranchProvisionArgs(["7", Base]);

    assert.equal(config.repositoryId, 42);
    assert.equal(config.installationId, 2);
    assert.deepEqual(args, { issue: 7, expectedBase: Base });
  });

  it("refuses credentials from other trust boundaries", () => {
    for (const name of [
      "AIR_AGENT_TOKEN",
      "AIR_AGENT_SIGNING_KEY",
      "AIR_OPERATOR_SIGNING_KEY",
      "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
      "AIR_AGENT_CHECKOUT_TOKEN",
      "AIR_GITHUB_APP_INSTALLATION_TOKEN",
      "GH_TOKEN",
    ])
      assert.throws(
        () => readBranchProvisionConfig({ ...env, [name]: "fixture" }),
        /Branch provisioner must not hold/,
      );
  });

  it("rejects incomplete configuration and invalid arguments", () => {
    for (const name of Object.keys(env))
      assert.throws(() => readBranchProvisionConfig({ ...env, [name]: "" }));
    for (const argv of [
      [],
      ["01", Base],
      ["0", Base],
      ["7", "main"],
      ["7", Base, "refs/heads/main"],
      ["9007199254740992", Base],
    ])
      assert.throws(() => readBranchProvisionArgs(argv));
    assert.throws(() =>
      readBranchProvisionConfig({ ...env, AIR_PUSH_REPOSITORY_ID: "1e2" }),
    );
  });

  it("issues a scoped token and creates only the issue ref", async () => {
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const config = readBranchProvisionConfig({
      ...env,
      AIR_GITHUB_APP_PRIVATE_KEY_PEM: key,
    });
    const calls: Array<{ url: string; init: Parameters<HttpRequest>[1] }> = [];
    const request: HttpRequest = async (url, init) => {
      calls.push({ url, init });
      const path = new URL(url).pathname;
      const body = (payload: unknown, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
      });
      if (path === "/app/installations/2/access_tokens")
        return body(
          {
            token: "scoped-write",
            repository_id: 42,
            repositories: [{ id: 42 }],
            permissions: { contents: "write", metadata: "read" },
            expires_at: new Date(Now + 3_600_000).toISOString(),
          },
          201,
        );
      if (path === "/repos/fixture/project")
        return body({ id: 42, default_branch: "main" });
      if (path.endsWith("/issues/7"))
        return body({ number: 7, state: "open" });
      if (path.endsWith("/git/ref/heads/main"))
        return body({
          ref: "refs/heads/main",
          object: { type: "commit", sha: Base },
        });
      if (path.endsWith("/git/ref/heads/air/issue-7")) return body({}, 404);
      if (path.endsWith("/git/refs"))
        return body(
          {
            ref: "refs/heads/air/issue-7",
            object: { type: "commit", sha: Base },
          },
          201,
        );
      throw new Error("Unexpected request");
    };

    const result = await runBranchProvision(
      config,
      { issue: 7, expectedBase: Base },
      { request, now: () => Now },
    );

    assert.equal(result, BranchProvisionResult.Created);
    const mutations = calls.filter((call) => call.init.method !== "GET");
    assert.equal(mutations.length, 2);
    assert.deepEqual(JSON.parse(mutations[0].init.body ?? ""), {
      repository_ids: [42],
      permissions: { contents: "write" },
    });
    assert.equal(
      mutations[1].url,
      "https://api.github.com/repos/fixture/project/git/refs",
    );
    assert.equal(
      mutations[1].init.headers.Authorization,
      "Bearer scoped-write",
    );
    assert.deepEqual(JSON.parse(mutations[1].init.body ?? ""), {
      ref: "refs/heads/air/issue-7",
      sha: Base,
    });
  });
});
