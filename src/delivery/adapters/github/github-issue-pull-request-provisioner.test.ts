import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InstallationToken } from "./github-app-privileged-writer.js";
import {
  GitHubIssuePullRequestProvisioner,
  PullRequestProvisionStatus as Status,
} from "./github-issue-pull-request-provisioner.js";
import type { HttpRequest } from "./github-rest-client.js";

const Now = 1_800_000_000_000;
const Base = "a".repeat(40);
const Head = "b".repeat(40);
const Other = "c".repeat(40);
const Branch = "air/issue-7";
const Input = { issue: 7, expectedHead: Head, expectedBase: Base };
const Repo = { owner: "fixture", repo: "project", repositoryId: 42 };

function gitRef(branch: string, sha: string) {
  return { ref: `refs/heads/${branch}`, object: { type: "commit", sha } };
}

function pull() {
  return {
    number: 10,
    state: "open",
    head: { ref: Branch, sha: Head, repo: { id: 42 } },
    base: { ref: "main", sha: Base, repo: { id: 42 } },
  };
}

function response(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

type Call = Readonly<{
  path: string;
  method: string;
  body?: string;
  token: string;
}>;

type Override = (call: Call) => ReturnType<typeof response> | undefined;

function setup(override: Override = () => undefined) {
  const calls: Call[] = [];
  const issued: number[] = [];
  let credential: InstallationToken | null = {
    repositoryId: 42,
    token: "pr-only-token",
    expiresAt: Now + 120_000,
  };
  let now = Now;
  let created = false;
  const request: HttpRequest = async (url, init) => {
    const prefix = "https://api.github.com/repos/fixture/project";
    assert.ok(url.startsWith(prefix));
    const path = url.slice(prefix.length);
    const call = {
      path,
      method: init.method,
      body: init.body,
      token: init.headers.Authorization,
    };
    calls.push(call);
    const custom = override(call);
    if (custom) return custom;
    if (path === "") return response({ id: 42, default_branch: "main" });
    if (path === "/issues/7") return response({ number: 7, state: "open" });
    if (path === "/git/ref/heads/main") return response(gitRef("main", Base));
    if (path === `/git/ref/heads/${Branch}`) {
      return response(gitRef(Branch, Head));
    }
    if (path.startsWith("/pulls?")) return response(created ? [pull()] : []);
    if (path === "/pulls") {
      created = true;
      return response(pull(), 201);
    }
    if (path === "/pulls/10") return response(pull());
    throw new Error("Unexpected request");
  };
  const provisioner = new GitHubIssuePullRequestProvisioner(
    Repo,
    {
      issuePullRequest: async (id) => {
        issued.push(id);
        return credential;
      },
    },
    { request, now: () => now },
  );
  return {
    calls,
    issued,
    provisioner,
    setCredential: (value: InstallationToken | null) => (credential = value),
    setNow: (value: number) => (now = value),
    writes: () => calls.filter((call) => call.method !== "GET"),
  };
}

describe("GitHubIssuePullRequestProvisioner", () => {
  it("creates one PR and verifies both refs afterward", async () => {
    const fixture = setup();

    const result = await fixture.provisioner.provision(Input);

    assert.deepEqual(result, { status: Status.Created, number: 10 });
    assert.deepEqual(fixture.issued, [42]);
    assert.equal(fixture.writes().length, 1);
    const write = fixture.writes()[0];
    assert.equal(write.path, "/pulls");
    assert.equal(write.method, "POST");
    assert.equal(write.token, "Bearer pr-only-token");
    assert.deepEqual(JSON.parse(write.body ?? ""), {
      title: "AIR issue #7",
      body: "AIR-Issue: #7\n\nCreated by the AIR trusted PR provisioner. Not approval to merge.",
      head: Branch,
      base: "main",
    });
    const list = fixture.calls.find((call) => call.path.startsWith("/pulls?"));
    assert.ok(list);
    const query = new URL(list.path, "https://fixture.test").searchParams;
    assert.equal(query.get("state"), "all");
    assert.equal(query.get("head"), "fixture:air/issue-7");
    assert.equal(query.get("per_page"), "2");
    const postIndex = fixture.calls.indexOf(write);
    assert.deepEqual(
      fixture.calls.slice(postIndex + 1).map((call) => call.path),
      [
        "/pulls/10",
        "",
        "/issues/7",
        "/git/ref/heads/main",
        `/git/ref/heads/${Branch}`,
        list.path,
      ],
    );
  });

  it("rejects invalid inputs before token issuance", async () => {
    const fixture = setup();
    for (const input of [
      { ...Input, issue: 0 },
      { ...Input, issue: 1.5 },
      { ...Input, expectedHead: "main" },
      { ...Input, expectedBase: "a".repeat(39) },
      { ...Input, expectedHead: Base },
    ]) {
      assert.deepEqual(await fixture.provisioner.provision(input), {
        status: Status.Refused,
      });
    }
    assert.equal(fixture.issued.length, 0);
    assert.equal(fixture.calls.length, 0);
  });

  it("returns the exact existing open PR without mutation", async () => {
    const fixture = setup((call) =>
      call.path.startsWith("/pulls?") ? response([pull()]) : undefined,
    );

    assert.deepEqual(await fixture.provisioner.provision(Input), {
      status: Status.AlreadyPresent,
      number: 10,
    });
    assert.equal(fixture.writes().length, 0);
  });

  const duplicateCases = [
    { name: "closed prior PR", payload: [{ ...pull(), state: "closed" }] },
    { name: "multiple prior PRs", payload: [pull(), pull()] },
    {
      name: "fork head",
      payload: [{ ...pull(), head: { ...pull().head, repo: { id: 43 } } }],
    },
    {
      name: "other target",
      payload: [{ ...pull(), base: { ...pull().base, ref: "develop" } }],
    },
    {
      name: "different head SHA",
      payload: [{ ...pull(), head: { ...pull().head, sha: Other } }],
    },
    { name: "invalid list", payload: { number: 10 } },
  ];

  for (const item of duplicateCases) {
    it(`refuses ${item.name} instead of opening another PR`, async () => {
      const fixture = setup((call) =>
        call.path.startsWith("/pulls?") ? response(item.payload) : undefined,
      );

      assert.deepEqual(await fixture.provisioner.provision(Input), {
        status: Status.Refused,
      });
      assert.equal(fixture.writes().length, 0);
    });
  }

  const evidenceCases = [
    {
      name: "wrong repo",
      path: "",
      payload: { id: 43, default_branch: "main" },
    },
    {
      name: "issue branch as default",
      path: "",
      payload: { id: 42, default_branch: Branch },
    },
    {
      name: "closed issue",
      path: "/issues/7",
      payload: { number: 7, state: "closed" },
    },
    {
      name: "PR as issue",
      path: "/issues/7",
      payload: { number: 7, state: "open", pull_request: {} },
    },
    {
      name: "mismatched issue",
      path: "/issues/7",
      payload: { number: 8, state: "open" },
    },
    {
      name: "stale base",
      path: "/git/ref/heads/main",
      payload: gitRef("main", Other),
    },
    {
      name: "stale issue head",
      path: `/git/ref/heads/${Branch}`,
      payload: gitRef(Branch, Other),
    },
    {
      name: "wrong ref",
      path: `/git/ref/heads/${Branch}`,
      payload: gitRef("air/issue-8", Head),
    },
  ];

  for (const item of evidenceCases) {
    it(`refuses ${item.name} without writing`, async () => {
      const fixture = setup((call) =>
        call.path === item.path ? response(item.payload) : undefined,
      );

      assert.deepEqual(await fixture.provisioner.provision(Input), {
        status: Status.Refused,
      });
      assert.equal(fixture.writes().length, 0);
    });
  }

  it("rechecks the issue head after duplicate lookup", async () => {
    let reads = 0;
    const fixture = setup((call) => {
      if (call.path !== `/git/ref/heads/${Branch}`) return undefined;
      reads += 1;
      return response(gitRef(Branch, reads === 1 ? Head : Other));
    });

    assert.deepEqual(await fixture.provisioner.provision(Input), {
      status: Status.Refused,
    });
    assert.equal(fixture.writes().length, 0);
  });

  it("refuses missing or invalid credentials before I/O", async () => {
    const token = {
      token: "fixture",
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

      assert.deepEqual(await fixture.provisioner.provision(Input), {
        status: Status.Refused,
      });
      assert.equal(fixture.calls.length, 0);
    }
  });

  it("rechecks credential lifetime before POST", async () => {
    const fixture = setup((call) => {
      if (call.path.startsWith("/pulls?")) fixture.setNow(Now + 100_000);
      return undefined;
    });

    assert.deepEqual(await fixture.provisioner.provision(Input), {
      status: Status.Refused,
    });
    assert.equal(fixture.writes().length, 0);
  });

  it("requires reconciliation after a failed POST without retry", async () => {
    for (const status of [409, 422, 500]) {
      const fixture = setup((call) =>
        call.method === "POST" ? response({}, status) : undefined,
      );

      assert.deepEqual(await fixture.provisioner.provision(Input), {
        status: Status.Reconcile,
      });
      assert.equal(fixture.writes().length, 1);
    }
  });

  it("reconciles a mismatched creation response", async () => {
    const fixture = setup((call) =>
      call.method === "POST"
        ? response({ ...pull(), head: { ...pull().head, sha: Other } }, 201)
        : undefined,
    );

    assert.deepEqual(await fixture.provisioner.provision(Input), {
      status: Status.Reconcile,
    });
    assert.equal(fixture.writes().length, 1);
  });

  it("reconciles a concurrent PR discovered after POST", async () => {
    let reads = 0;
    const fixture = setup((call) => {
      if (!call.path.startsWith("/pulls?")) return undefined;
      reads += 1;
      if (reads === 1) return response([]);
      return response([pull(), { ...pull(), number: 11 }]);
    });

    assert.deepEqual(await fixture.provisioner.provision(Input), {
      status: Status.Reconcile,
    });
    assert.equal(fixture.writes().length, 1);
  });

  it("reconciles changed PR or refs after POST", async () => {
    const changedPr = setup((call) =>
      call.path === "/pulls/10"
        ? response({ ...pull(), base: { ...pull().base, sha: Other } })
        : undefined,
    );
    let reads = 0;
    const changedRef = setup((call) => {
      if (call.path !== `/git/ref/heads/${Branch}`) return undefined;
      reads += 1;
      return response(gitRef(Branch, reads < 3 ? Head : Other));
    });

    for (const fixture of [changedPr, changedRef]) {
      assert.deepEqual(await fixture.provisioner.provision(Input), {
        status: Status.Reconcile,
      });
      assert.equal(fixture.writes().length, 1);
    }
  });

  it("opens the PR at the current heads of both branches", async () => {
    // Arrange
    const fixture = setup();

    // Act
    const result = await fixture.provisioner.provisionCurrent(7);

    // Assert
    assert.deepEqual(result, { status: Status.Created, number: 10 });
    assert.equal(fixture.writes().length, 1);
  });

  it("is a no-op when the issue's PR is already open", async () => {
    // Arrange
    const fixture = setup((call) =>
      call.path.startsWith("/pulls?") ? response([pull()]) : undefined,
    );

    // Act
    const result = await fixture.provisioner.provisionCurrent(7);

    // Assert
    assert.deepEqual(result, { status: Status.AlreadyPresent, number: 10 });
    assert.equal(fixture.writes().length, 0);
  });

  it("refuses when the issue branch was never published", async () => {
    // Arrange
    const fixture = setup((call) =>
      call.path === `/git/ref/heads/${Branch}`
        ? response({ message: "Not Found" }, 404)
        : undefined,
    );

    // Act
    const result = await fixture.provisioner.provisionCurrent(7);

    // Assert
    assert.deepEqual(result, { status: Status.Refused });
    assert.equal(fixture.writes().length, 0);
  });

  it("refuses an invalid issue without any request", async () => {
    // Arrange
    const fixture = setup();

    // Act
    const result = await fixture.provisioner.provisionCurrent(0);

    // Assert
    assert.deepEqual(result, { status: Status.Refused });
    assert.equal(fixture.calls.length, 0);
  });
});
