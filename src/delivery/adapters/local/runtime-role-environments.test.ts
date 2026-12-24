import assert from "node:assert/strict";
import {
  mkdtemp,
  realpath,
  mkdir,
  rm,
  writeFile,
  chmod,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeRoleEnvironments } from "./runtime-role-environments.js";

const identity = { AIR_REPOSITORY: "fixture/project", AIR_MODE: "lite" };
const integrity = {
  AIR_LITE_TRUSTED_HEAD: "a".repeat(40),
  AIR_LITE_INTEGRITY_FILE: "/trusted/checkpoint.json",
  AIR_OPERATOR_PUBLIC_KEY: "public-operator",
};
const accounts = {
  AIR_AGENT_LOGIN: "agent",
  AIR_OPERATOR_LOGIN: "operator",
  AIR_AGENT_PUBLIC_KEY: "public-agent",
};
const approval = {
  AIR_APPROVER_LOGINS: "reviewer",
  AIR_STATE_ANCHORS: "require",
};
const state = {
  AIR_STATE_DIR: "/trusted/state",
  AIR_LAUNCH_DIR: "/trusted/queue",
  AIR_AUDIT_LOG: "/trusted/poller.jsonl",
};
const commandPaths = {
  AIR_COMMAND_SOCKET_ROOT: "/trusted/commands",
  AIR_COMMAND_CONTROL_DIR: "/trusted/control",
};
function fixture() {
  return {
    poller: {
      ...identity,
      ...integrity,
      ...accounts,
      ...approval,
      ...state,
      AIR_GITHUB_TOKEN: "poller-token",
      AIR_OPERATOR_SIGNING_KEY: "operator-key",
      AIR_AGENT_LAUNCH_PHASES: "build",
    },
    push: {
      ...identity,
      ...integrity,
      AIR_PUSH_REPOSITORY_ID: "42",
      AIR_PUSH_READ_TOKEN: "push-token",
      AIR_GITHUB_APP_ID: "1",
      AIR_GITHUB_APP_INSTALLATION_ID: "2",
      AIR_GITHUB_APP_PRIVATE_KEY_PEM: "push-key",
      AIR_PUSH_SOCKET_DIR: "/trusted/push",
      AIR_PUSH_INGRESS_DIR: "/trusted/ingress",
      AIR_PUSH_QUARANTINE_DIR: "/trusted/quarantine",
      AIR_PUSH_APPROVAL_DIR: "/trusted/approvals",
    },
    command: {
      ...identity,
      ...integrity,
      ...accounts,
      ...approval,
      ...commandPaths,
      AIR_AGENT_COMMAND_REPOSITORY_ID: "42",
      AIR_AGENT_TOKEN: "command-token",
      AIR_AGENT_SIGNING_KEY: "command-key",
      AIR_AUDIT_LOG: "/trusted/commands.jsonl",
    },
    queue: {
      ...identity,
      ...commandPaths,
      AIR_AGENT_LOGIN: "agent",
      AIR_CHECKOUT_REPOSITORY_ID: "42",
      AIR_CHECKOUT_APP_ID: "3",
      AIR_CHECKOUT_APP_INSTALLATION_ID: "4",
      AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "checkout-key",
      AIR_PUSH_SOCKET_HOST: "/trusted/push/push.sock",
      AIR_BROKER_DOCKER_SOCKET: "/var/run/docker.sock",
      AIR_BROKER_EGRESS_NETWORK: "air-egress",
      AIR_BROKER_EGRESS_PROXY: "http://172.30.42.2:3128",
      AIR_LAUNCH_DIR: state.AIR_LAUNCH_DIR,
      ANTHROPIC_API_KEY: "model-key",
    },
    ui: {
      ...identity,
      ...accounts,
      ...state,
      AIR_OPERATOR_PUBLIC_KEY: integrity.AIR_OPERATOR_PUBLIC_KEY,
      AIR_UI_TOKEN: "ui-token",
      AIR_UI_HOST: "127.0.0.1",
    },
  };
}

test("only returns non-secret host facts from five separately scoped roles", () => {
  assert.deepEqual(
    new RuntimeRoleEnvironments().validate(fixture(), identity.AIR_REPOSITORY),
    {
      repository: identity.AIR_REPOSITORY,
      repositoryId: 42,
      dockerSocket: "/var/run/docker.sock",
      egressNetwork: "air-egress",
      egressProxy: "http://172.30.42.2:3128",
    },
  );
});

test("refuses credential mixing, identity mismatch, unsafe paths and non-local UI", () => {
  const policy = new RuntimeRoleEnvironments();
  const base = fixture();
  const bad = [
    {
      ...base,
      queue: { ...base.queue, AIR_OPERATOR_SIGNING_KEY: "unexpected" },
    },
    { ...base, queue: { ...base.queue, NODE_OPTIONS: "unexpected" } },
    {
      ...base,
      command: { ...base.command, AIR_AGENT_COMMAND_REPOSITORY_ID: "43" },
    },
    {
      ...base,
      command: {
        ...base.command,
        AIR_AGENT_TOKEN: base.poller.AIR_GITHUB_TOKEN,
      },
    },
    {
      ...base,
      push: { ...base.push, AIR_PUSH_APPROVAL_DIR: "/trusted/push/approval" },
    },
    {
      ...base,
      push: { ...base.push, AIR_LITE_INTEGRITY_FILE: "/other/checkpoint" },
    },
    { ...base, ui: { ...base.ui, AIR_UI_HOST: "0.0.0.0" } },
    { ...base, ui: { ...base.ui, AIR_MODE: "legacy" } },
  ];
  for (const env of bad)
    assert.throws(() => policy.validate(env, identity.AIR_REPOSITORY));
});

test("reads private files outside checkout and refuses weak permissions and symlinks", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-roles-")));
  try {
    const checkout = join(root, "checkout");
    const secrets = join(root, "secrets");
    await mkdir(checkout, { mode: 0o700 });
    await mkdir(secrets, { mode: 0o700 });
    for (const [role, env] of Object.entries(fixture())) {
      await writeFile(
        join(secrets, `${role}.env`),
        Object.entries(env)
          .map(([name, value]) => `${name}=${value}`)
          .join("\n"),
        { mode: 0o600 },
      );
    }
    const policy = new RuntimeRoleEnvironments();
    assert.equal(
      (await policy.read(secrets, checkout, identity.AIR_REPOSITORY))
        .repositoryId,
      42,
    );
    await assert.rejects(
      policy.read(secrets, root, identity.AIR_REPOSITORY),
      /outside/,
    );
    const snapshot = await policy.snapshot(
      secrets,
      checkout,
      identity.AIR_REPOSITORY,
    );
    const queueEnv = snapshot.environment("queue");
    assert.equal(queueEnv.ANTHROPIC_API_KEY, "model-key");
    assert.equal(queueEnv.AIR_AGENT_TOKEN, undefined);
    assert.equal(snapshot.environment("push").ANTHROPIC_API_KEY, undefined);
    assert.equal(
      snapshot.environment("poller").AIR_GITHUB_TOKEN,
      "poller-token",
    );
    assert.equal(snapshot.environment("command").AIR_GITHUB_TOKEN, undefined);
    const file = join(secrets, "queue.env");
    await chmod(file, 0o644);
    assert.deepEqual(snapshot.environment("queue"), queueEnv);
    await assert.rejects(
      policy.read(secrets, checkout, identity.AIR_REPOSITORY),
      /private queue.env/,
    );
    await rm(file);
    await symlink(join(secrets, "push.env"), file);
    await assert.rejects(
      policy.read(secrets, checkout, identity.AIR_REPOSITORY),
      /private queue.env/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
