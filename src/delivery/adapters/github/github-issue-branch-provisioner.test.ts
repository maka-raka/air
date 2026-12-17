import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BranchProvisionResult,
  GitHubIssueBranchProvisioner,
} from "./github-issue-branch-provisioner.js";
import type { InstallationToken } from "./github-app-privileged-writer.js";
import type { HttpRequest } from "./github-rest-client.js";

const Base = "a".repeat(40);
const Other = "b".repeat(40);
const Repo = "https://api.github.com/repos/fixture/project";
const Now = 1_800_000_000_000;
const WriteToken = "scoped-app-token";

function ref(branch: string, sha = Base) {
  return { ref: `refs/heads/${branch}`, object: { type: "commit", sha } };
}

function response(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

type Request = Readonly<{
  path: string;
  method: string;
  token: string;
  body?: string;
}>;

type Override = (call: Request) => ReturnType<typeof response> | undefined;

function setup(override: Override = () => undefined) {
  const calls: Request[] = [];
  const issues: number[] = [];
  let credential: InstallationToken | null = {
    token: WriteToken,
    repositoryId: 42,
    expiresAt: Now + 120_000,
  };
  let now = Now;
  const request: HttpRequest = async (url, init) => {
    assert.ok(url.startsWith(Repo));
    const path = url.slice(Repo.length);
    const call = {
      path,
      method: init.method,
      token: init.headers.Authorization,
      body: init.body,
    };
    calls.push(call);
    const custom = override(call);
    if (custom) return custom;
    if (path === "") return response({ id: 42, default_branch: "main" });
    if (path === "/issues/7") return response({ number: 7, state: "open" });
    if (path === "/git/ref/heads/main") return response(ref("main"));
    if (path === "/git/ref/heads/air/issue-7") return response({}, 404);
    if (path === "/git/refs") return response(ref("air/issue-7"), 201);
    throw new Error("Unexpected endpoint");
  };
  const provisioner = new GitHubIssueBranchProvisioner(
    { owner: "fixture", repo: "project", repositoryId: 42 },
    "read-token",
    {
      issue: async (id) => {
        issues.push(id);
        return credential;
      },
    },
    { request, now: () => now },
  );
  return {
    calls,
    issues,
    provisioner,
    setCredential: (value: InstallationToken | null) => (credential = value),
    setNow: (value: number) => (now = value),
    writes: () => calls.filter((call) => call.method !== "GET"),
  };
}

describe("GitHubIssueBranchProvisioner", () => {
  it("creates the issue ref from the pinned default head", async () => {
    const fixture = setup();

    const result = await fixture.provisioner.provision(7, Base);

    assert.equal(result, BranchProvisionResult.Created);
    assert.deepEqual(fixture.issues, [42]);
    assert.deepEqual(
      fixture.calls.map((call) => [call.method, call.path, call.token]),
      [
        ["GET", "", "Bearer read-token"],
        ["GET", "/issues/7", "Bearer read-token"],
        ["GET", "/git/ref/heads/main", "Bearer read-token"],
        ["GET", "/git/ref/heads/air/issue-7", "Bearer read-token"],
        ["GET", "", `Bearer ${WriteToken}`],
        ["GET", "/issues/7", "Bearer read-token"],
        ["GET", "/git/ref/heads/main", `Bearer ${WriteToken}`],
        ["POST", "/git/refs", `Bearer ${WriteToken}`],
      ],
    );
    assert.deepEqual(JSON.parse(fixture.writes()[0].body ?? ""), {
      ref: "refs/heads/air/issue-7",
      sha: Base,
    });
  });

  it("never updates an existing ref", async () => {
    for (const sha of [Base, Other]) {
      const fixture = setup((call) =>
        call.path === "/git/ref/heads/air/issue-7"
          ? response(ref("air/issue-7", sha))
          : undefined,
      );

      const result = await fixture.provisioner.provision(7, Base);

      assert.equal(
        result,
        sha === Base
          ? BranchProvisionResult.AlreadyPresent
          : BranchProvisionResult.Refused,
      );
      assert.equal(fixture.issues.length, 0);
      assert.equal(fixture.writes().length, 0);
    }
  });

  it("rejects invalid input before network access", async () => {
    const fixture = setup();

    for (const [issue, sha] of [
      [0, Base],
      [-7, Base],
      [7, "main"],
      [7, "a".repeat(39)],
    ] as const)
      assert.equal(
        await fixture.provisioner.provision(issue, sha),
        BranchProvisionResult.Refused,
      );

    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.issues.length, 0);
  });

  const invalidEvidence = [
    {
      name: "different repository",
      path: "",
      body: { id: 43, default_branch: "main" },
    },
    {
      name: "default branch in the issue namespace",
      path: "",
      body: { id: 42, default_branch: "air/issue-7" },
    },
    {
      name: "closed issue",
      path: "/issues/7",
      body: { number: 7, state: "closed" },
    },
    {
      name: "pull request as issue",
      path: "/issues/7",
      body: { number: 7, state: "open", pull_request: {} },
    },
    {
      name: "wrong issue",
      path: "/issues/7",
      body: { number: 8, state: "open" },
    },
    {
      name: "stale base",
      path: "/git/ref/heads/main",
      body: ref("main", Other),
    },
    {
      name: "malformed existing ref",
      path: "/git/ref/heads/air/issue-7",
      body: ref("air/issue-8"),
    },
  ];

  for (const evidence of invalidEvidence) {
    it(`refuses ${evidence.name} before credential issuance`, async () => {
      const fixture = setup((call) =>
        call.path === evidence.path ? response(evidence.body) : undefined,
      );

      assert.equal(
        await fixture.provisioner.provision(7, Base),
        BranchProvisionResult.Refused,
      );
      assert.equal(fixture.issues.length, 0);
      assert.equal(fixture.writes().length, 0);
    });
  }

  it("refuses a changed default head after issuance", async () => {
    const fixture = setup((call) =>
      call.path === "/git/ref/heads/main" &&
      call.token === `Bearer ${WriteToken}`
        ? response(ref("main", Other))
        : undefined,
    );

    assert.equal(
      await fixture.provisioner.provision(7, Base),
      BranchProvisionResult.Refused,
    );
    assert.deepEqual(fixture.issues, [42]);
    assert.equal(fixture.writes().length, 0);
  });

  it("refuses a changed issue state before creating the ref", async () => {
    let reads = 0;
    const fixture = setup((call) => {
      if (call.path !== "/issues/7") return undefined;
      reads += 1;
      return response({ number: 7, state: reads === 1 ? "open" : "closed" });
    });

    assert.equal(
      await fixture.provisioner.provision(7, Base),
      BranchProvisionResult.Refused,
    );
    assert.equal(fixture.writes().length, 0);
  });

  it("refuses a repository mismatch under the write token", async () => {
    const fixture = setup((call) =>
      call.path === "" && call.token === `Bearer ${WriteToken}`
        ? response({ id: 43, default_branch: "main" })
        : undefined,
    );

    assert.equal(
      await fixture.provisioner.provision(7, Base),
      BranchProvisionResult.Refused,
    );
    assert.equal(fixture.writes().length, 0);
  });

  it("refuses invalid installation credentials", async () => {
    const token = {
      token: WriteToken,
      repositoryId: 42,
      expiresAt: Now + 60_000,
    };
    for (const credential of [
      null,
      { ...token, repositoryId: 43 },
      { ...token, token: "" },
      { ...token, expiresAt: Now },
      { ...token, expiresAt: Now + 3_661_000 },
    ]) {
      const fixture = setup();
      fixture.setCredential(credential);

      assert.equal(
        await fixture.provisioner.provision(7, Base),
        BranchProvisionResult.Refused,
      );
      assert.equal(fixture.writes().length, 0);
    }
  });

  it("checks expiry again before the mutation", async () => {
    const fixture = setup((call) => {
      if (call.token === `Bearer ${WriteToken}`) fixture.setNow(Now + 100_000);
      return undefined;
    });

    assert.equal(
      await fixture.provisioner.provision(7, Base),
      BranchProvisionResult.Refused,
    );
    assert.equal(fixture.writes().length, 0);
  });

  it("does not retry conflicts or ambiguous writes", async () => {
    for (const status of [409, 422, 500]) {
      const fixture = setup((call) =>
        call.method === "POST"
          ? response({ token: WriteToken }, status)
          : undefined,
      );

      assert.equal(
        await fixture.provisioner.provision(7, Base),
        BranchProvisionResult.Refused,
      );
      assert.equal(fixture.writes().length, 1);
      assert.equal(fixture.writes()[0].method, "POST");
    }
  });

  it("does not trust an incorrect create response", async () => {
    const fixture = setup((call) =>
      call.method === "POST"
        ? response(ref("air/issue-7", Other), 201)
        : undefined,
    );

    assert.equal(
      await fixture.provisioner.provision(7, Base),
      BranchProvisionResult.Refused,
    );
    assert.equal(fixture.writes().length, 1);
  });

  it("does not mistake a forbidden lookup for an absent branch", async () => {
    const fixture = setup((call) =>
      call.path === "/git/ref/heads/air/issue-7"
        ? response({}, 403)
        : undefined,
    );

    assert.equal(
      await fixture.provisioner.provision(7, Base),
      BranchProvisionResult.Refused,
    );
    assert.equal(fixture.issues.length, 0);
    assert.equal(fixture.writes().length, 0);
  });
});
