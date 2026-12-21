import { StateAnchorMode } from "../domain/trust-policy.js";
import { verifyAuditChain } from "../adapters/local/hash-chained-audit-log.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  composeDeploy,
  parseDeployArgs,
  readDeployConfig,
  render,
} from "./deploy-cli.js";
import type { DeployConfig } from "./deploy-cli.js";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import {
  Ed25519RecordSigner,
  generateRecordKeys,
} from "../adapters/signature/record-signature.js";

const KEYS = generateRecordKeys();
const OPERATOR_KEYS = generateRecordKeys();
const DEPLOY_KEYS = generateRecordKeys();
const SIGNER = Ed25519RecordSigner.fromBase64(KEYS.privateKey);
/** A record marker signed with the agent key for issue 42 of repository 123. */
const signedMarker = (record: unknown) => {
  const encoded = JSON.stringify(record);
  const sig = SIGNER.sign({ sourceId: 123, issue: 42 }, encoded);
  return `<!-- air:record ${encoded} sig=${sig} -->`;
};

const DEPLOYER = { id: 88, login: "air-deployer" };
const AGENT = { id: 77, login: "air-agent" };
const OPERATOR = { id: 9, login: "air-bot" };
const MALLORY = { id: 66, login: "mallory" };
const SHA = "abc1234";
const MERGE = "def5678";
const HEAD = "a".repeat(40);

/** Fake GitHub: issue 42, agent build report naming PR 57, one deployment. */
class FakeGitHub {
  labels: string[];
  readonly events: unknown[] = [];
  readonly posted: string[] = [];
  readonly paths: string[] = [];
  deploymentState = "success";
  compareStatus = "ahead";
  reviewedHead = HEAD;

  constructor(
    state: string,
    private readonly viewer = DEPLOYER,
    stateWriter = AGENT,
  ) {
    this.labels = [state];
    this.label([state], stateWriter);
  }

  private label(names: readonly string[], actor: typeof AGENT) {
    for (const name of names)
      this.events.push({ event: "labeled", label: { name }, actor });
  }

  readonly request: HttpRequest = async (url, init) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace("/repos/example/air", "");
    this.paths.push(`${init.method} ${path}${parsed.search}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const respond = (payload: unknown, status = 200) => ({
      ok: status < 400,
      status,
      json: async () => payload,
    });
    const report = `Build\n\n${signedMarker({
      kind: "report",
      phase: "build",
      at: "2026-11-11T10:00:00Z",
      facts: { pullRequest: 57, headSha: HEAD },
    })}`;
    const routes: Record<string, () => unknown> = {
      "GET ": () => ({ id: 123, full_name: "example/air" }),
      "GET /user": () => this.viewer,
      "GET /users/air-agent": () => AGENT,
      "GET /users/air-bot": () => OPERATOR,
      "GET /users/air-deployer": () => DEPLOYER,
      "GET /issues/42/events": () => this.events,
      "GET /issues/42": () => ({
        state: "open",
        labels: this.labels.map((name) => ({ name })),
      }),
      "PUT /issues/42/labels": () => {
        this.label(
          (body.labels as string[]).filter((n) => !this.labels.includes(n)),
          this.viewer,
        );
        this.labels = body.labels;
        return [];
      },
      "POST /issues/42/labels": () => {
        this.label(body.labels, this.viewer);
        this.labels = [...this.labels, ...body.labels];
        return [];
      },
      "GET /issues/42/comments": () => [
        {
          id: 1,
          body: report,
          user: { ...AGENT, type: "User" },
          issue_url: "https://api.github.com/repos/example/air/issues/42",
          html_url: "https://github.com/example/air/issues/42#c1",
          created_at: "2026-11-11T10:00:00Z",
          updated_at: "2026-11-11T10:00:00Z",
        },
      ],
      "POST /issues/42/comments": () => {
        this.posted.push(body.body);
        return {};
      },
      "GET /pulls/57": () => ({
        number: 57,
        merged: true,
        merge_commit_sha: MERGE,
        head: { sha: HEAD, ref: "air/issue-42", repo: { id: 123 } },
        base: { ref: "main", repo: { id: 123, default_branch: "main" } },
      }),
      "GET /pulls/57/reviews": () => [
        {
          state: "APPROVED",
          commit_id: this.reviewedHead,
          user: { id: 7, type: "User" },
        },
      ],
      "GET /deployments": () =>
        parsed.searchParams.get("environment") === "staging" &&
        parsed.searchParams.get("sha") === SHA
          ? [{ id: 9 }]
          : [],
      "GET /deployments/9/statuses": () => [{ state: this.deploymentState }],
      [`GET /compare/${MERGE}...${SHA}`]: () => ({
        status: this.compareStatus,
      }),
    };
    const route = routes[`${init.method} ${path}`];
    return route ? respond(route()) : respond({ message: path }, 500);
  };
}

const config: DeployConfig = {
  owner: "example",
  repo: "air",
  token: "deploy-token",
  accounts: {
    operatorLogin: "air-bot",
    agentLogin: "air-agent",
    deployLogin: "air-deployer",
  },
  recordPublicKey: KEYS.publicKey,
  deploySigningKey: DEPLOY_KEYS.privateKey,
  operatorPublicKey: OPERATOR_KEYS.publicKey,
  stateAnchors: StateAnchorMode.Bootstrap,
  runTtlMs: 7_200_000,
  environmentNames: { stage: "staging", prod: "production" },
};

/** Collects the audit lines the deploy reporter writes to the job log. */
class JobLog {
  text = "";
  readonly write = (line: string) => {
    this.text += line;
  };
}
const audit = new JobLog();

describe("deploy CLI composition", () => {
  it("writes a verifiable audit chain to the job log", async () => {
    const log = new JobLog();
    const github = new FakeGitHub("air:review:waiting");
    const deployment = await composeDeploy(config, github.request, log.write);

    await deployment.run(42, "stage", SHA);

    assert.match(log.text, /^air-audit: \{"seq":1,/);
    assert.equal(verifyAuditChain(log.text).ok, true);
  });

  it("does not advance on an approval for an older revision", async () => {
    const github = new FakeGitHub("air:review:waiting");
    github.reviewedHead = "b".repeat(40);
    const deployment = await composeDeploy(
      config,
      github.request,
      new JobLog().write,
    );
    const result = await deployment.run(42, "stage", SHA);
    assert.equal(result.result.ok, false);
    assert.ok(github.labels.includes("air:review:waiting"));
  });

  it("advances review:waiting to accept:ready on a verified stage deploy", async () => {
    const github = new FakeGitHub("air:review:waiting");
    const deployment = await composeDeploy(config, github.request, audit.write);

    const outcome = await deployment.run(42, "stage", SHA);

    assert.equal(render(outcome), "ok: air:accept:ready");
    assert.deepEqual(github.labels.sort(), [
      "air:accept:ready",
      "air:deployed:stage",
    ]);
    assert.equal(github.posted.length, 1);
    assert.match(
      github.posted[0]!,
      /<!-- air:state \{"phase":"accept","status":"ready".* sig=/,
    );
  });

  it("never overwrites blocked: marks, preserves state and notifies", async () => {
    const github = new FakeGitHub("air:review:blocked");
    const deployment = await composeDeploy(config, github.request, audit.write);

    const outcome = await deployment.run(42, "stage", SHA);

    assert.match(render(outcome), /^preserved: invalid-transition/);
    assert.deepEqual(github.labels.sort(), [
      "air:deployed:stage",
      "air:review:blocked",
    ]);
    assert.match(github.posted[0]!, /deployment-state-mismatch/);
  });

  it("preserves state when the deployed commit lacks the change", async () => {
    const github = new FakeGitHub("air:review:waiting");
    github.compareStatus = "behind";
    const deployment = await composeDeploy(config, github.request, audit.write);

    const outcome = await deployment.run(42, "stage", SHA);

    assert.match(
      render(outcome),
      /precondition-failed[\s\S]*changeIncluded: false/,
    );
    assert.ok(github.labels.includes("air:review:waiting"));
  });

  it("does not advance from a state label a person added by hand", async () => {
    const github = new FakeGitHub("air:review:waiting", DEPLOYER, MALLORY);
    const deployment = await composeDeploy(config, github.request, audit.write);

    const outcome = await deployment.run(42, "stage", SHA);

    assert.match(render(outcome), /untrusted-state/);
    assert.ok(github.labels.includes("air:review:waiting"));
    assert.ok(!github.labels.includes("air:accept:ready"));
  });

  it("refuses a token that is not the deployer's", async () => {
    const github = new FakeGitHub("air:review:waiting", AGENT);

    await assert.rejects(
      composeDeploy(config, github.request, audit.write),
      /not air-deployer/,
    );
  });
});

describe("parseDeployArgs and readDeployConfig", () => {
  it("parses an invocation", () => {
    assert.deepEqual(parseDeployArgs(["prod", "42", "ABC1234"]), {
      environment: "prod",
      issue: 42,
      sha: "abc1234",
    });
  });

  for (const argv of [
    [],
    ["qa", "42", SHA],
    ["stage", "x", SHA],
    ["stage", "42"],
  ]) {
    it(`rejects ${JSON.stringify(argv)}`, () => {
      assert.throws(() => parseDeployArgs(argv));
    });
  }

  it("requires distinct operator, deployer and agent accounts", () => {
    const env = {
      AIR_REPOSITORY: "example/air",
      AIR_DEPLOY_TOKEN: "t",
      AIR_OPERATOR_LOGIN: "air-bot",
      AIR_DEPLOY_LOGIN: "bot",
      AIR_AGENT_LOGIN: "BOT",
      AIR_AGENT_PUBLIC_KEY: "cHVibGlj",
      AIR_DEPLOY_SIGNING_KEY: "c2VjcmV0",
      AIR_OPERATOR_PUBLIC_KEY: "b3A=",
    };

    assert.throws(() => readDeployConfig(env), /different accounts/);
    assert.throws(
      () => readDeployConfig({ ...env, AIR_DEPLOY_LOGIN: "AIR-BOT" }),
      /different accounts/,
    );
    assert.throws(
      () => readDeployConfig({ ...env, AIR_DEPLOY_LOGIN: "" }),
      /AIR_DEPLOY_LOGIN/,
    );
    assert.deepEqual(
      readDeployConfig({ ...env, AIR_AGENT_LOGIN: "air-agent" })
        .environmentNames,
      { stage: "stage", prod: "prod" },
    );
    assert.throws(
      () =>
        readDeployConfig({
          ...env,
          AIR_AGENT_LOGIN: "air-agent",
          AIR_DEPLOY_SIGNING_KEY: "",
        }),
      /AIR_DEPLOY_SIGNING_KEY/,
    );
  });
});
