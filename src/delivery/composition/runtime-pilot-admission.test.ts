import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { RuntimePilotAdmission } from "./runtime-pilot-admission.js";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

function fixture() {
  const env = {
    poller: {
      AIR_GITHUB_TOKEN: "poll",
      AIR_OPERATOR_LOGIN: "operator",
      AIR_AGENT_LOGIN: "agent",
      AIR_APPROVER_LOGINS: "reviewer",
    },
    push: {
      AIR_PUSH_READ_TOKEN: "push",
      AIR_GITHUB_APP_ID: "1",
      AIR_GITHUB_APP_INSTALLATION_ID: "2",
      AIR_GITHUB_APP_PRIVATE_KEY_PEM: key,
    },
    command: { AIR_AGENT_TOKEN: "command" },
    ui: { AIR_UI_TOKEN: "ui" },
    queue: {
      AIR_CHECKOUT_APP_ID: "3",
      AIR_CHECKOUT_APP_INSTALLATION_ID: "4",
      AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: key,
    },
  };
  return {
    settings: {
      repository: "fixture/project",
      repositoryId: 42,
      dockerSocket: "/docker.sock",
      egressNetwork: "fixture",
      egressProxy: "http://172.30.42.2:3128",
    },
    environment: (role: RuntimeRole) => ({ ...env[role] }),
  };
}

const users: Record<string, Readonly<{ id: number; login: string }>> = {
  operator: { id: 1, login: "operator" },
  agent: { id: 2, login: "agent" },
  reviewer: { id: 3, login: "reviewer" },
};
const ok = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => data,
});

function transport(
  options: {
    repositoryId?: number;
    private?: boolean;
    wrongViewer?: boolean;
    extraPermission?: boolean;
  } = {},
) {
  const calls: { url: string; method: string }[] = [];
  const request: HttpRequest = async (url, init) => {
    calls.push({ url, method: init.method });
    if (url.endsWith("/repos/fixture/project"))
      return ok({
        id: options.repositoryId ?? 42,
        full_name: "Fixture/Project",
        private: options.private ?? true,
        archived: false,
        disabled: false,
      });
    if (url.endsWith("/user")) {
      const viewers = {
        "Bearer poll": users.operator,
        "Bearer command": options.wrongViewer ? users.operator : users.agent,
        "Bearer ui": users.reviewer,
      } as Record<string, unknown>;
      return ok(viewers[init.headers.Authorization]);
    }
    const login = /\/users\/([^/]+)$/.exec(url)?.[1];
    if (login) return ok(users[login]);
    if (url.endsWith("/access_tokens")) {
      const body = JSON.parse(init.body ?? "{}");
      assert.deepEqual(body.repository_ids, [42]);
      const contents = url.includes("/2/") ? "write" : "read";
      assert.deepEqual(body.permissions, { contents });
      return ok({
        token: "synthetic-token",
        expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        repositories: [{ id: 42 }],
        permissions: {
          contents,
          metadata: "read",
          ...(options.extraPermission ? { issues: "write" } : {}),
        },
      });
    }
    throw new Error("unexpected request");
  };
  return { request, calls };
}

test("verifies every role's private repository and scoped App profiles", async () => {
  const { request, calls } = transport();
  await new RuntimePilotAdmission(fixture(), request).verify();
  assert.equal(
    calls.filter((call) => call.url.endsWith("/repos/fixture/project")).length,
    4,
  );
  assert.equal(calls.filter((call) => call.method === "POST").length, 2);
});

test("refuses public or wrong repositories, incorrect identities and excessive App permissions", async () => {
  for (const options of [
    { private: false },
    { repositoryId: 99 },
    { wrongViewer: true },
    { extraPermission: true },
  ]) {
    const { request } = transport(options);
    await assert.rejects(
      new RuntimePilotAdmission(fixture(), request).verify(),
      { message: "Pilot repository or credential admission refused" },
    );
  }
});
