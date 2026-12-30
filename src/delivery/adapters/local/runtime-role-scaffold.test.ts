import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import {
  RuntimeRoleEnvironments,
  RuntimeRoleSchema,
} from "./runtime-role-environments.js";
import { RuntimeRoleScaffold } from "./runtime-role-scaffold.js";

const Repository = "fixture/project";
const HostPaths = [
  "AIR_STATE_DIR",
  "AIR_LAUNCH_DIR",
  "AIR_AUDIT_LOG",
  "AIR_LITE_INTEGRITY_FILE",
  "AIR_PUSH_SOCKET_DIR",
  "AIR_PUSH_SOCKET_HOST",
  "AIR_COMMAND_SOCKET_ROOT",
  "AIR_COMMAND_CONTROL_DIR",
];
const Synthetic: Readonly<Record<string, string>> = {
  AIR_LITE_TRUSTED_HEAD: "a".repeat(40),
  AIR_OPERATOR_PUBLIC_KEY: "public-operator",
  AIR_AGENT_LOGIN: "agent",
  AIR_OPERATOR_LOGIN: "operator",
  AIR_AGENT_PUBLIC_KEY: "public-agent",
  AIR_APPROVER_LOGINS: "reviewer",
  AIR_GITHUB_TOKEN: "poller-token",
  AIR_OPERATOR_SIGNING_KEY: "operator-key",
  AIR_AGENT_LAUNCH_PHASES: "build",
  AIR_PUSH_REPOSITORY_ID: "42",
  AIR_PUSH_READ_TOKEN: "push-token",
  AIR_GITHUB_APP_ID: "1",
  AIR_GITHUB_APP_INSTALLATION_ID: "2",
  AIR_GITHUB_APP_PRIVATE_KEY_PEM: "push-key",
  AIR_AGENT_COMMAND_REPOSITORY_ID: "42",
  AIR_AGENT_TOKEN: "command-token",
  AIR_AGENT_SIGNING_KEY: "command-key",
  AIR_CHECKOUT_REPOSITORY_ID: "42",
  AIR_CHECKOUT_APP_ID: "3",
  AIR_CHECKOUT_APP_INSTALLATION_ID: "4",
  AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "checkout-key",
  AIR_BROKER_DOCKER_SOCKET: "/var/run/docker.sock",
  AIR_BROKER_EGRESS_NETWORK: "air-egress",
  AIR_BROKER_EGRESS_PROXY: "http://172.30.42.2:3128",
  ANTHROPIC_API_KEY: "model-key",
  AIR_UI_TOKEN: "ui-token",
};

test("private scaffold uses the live role schema and validates after manual completion", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-scaffold-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  const directory = join(root, "roles with space");
  await mkdir(checkout, { mode: 0o700 });
  await new RuntimeRoleScaffold(checkout).create(directory, Repository);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  const names = await readdir(directory);
  assert.deepEqual(
    names.sort(),
    [
      "command.env",
      "poller.env",
      "push-approver.env",
      "push.env",
      "queue.env",
      "ui.env",
    ],
    "role files and the approver key only; contained roles keep their state on volumes",
  );
  const approver = parseEnv(
    await readFile(join(directory, "push-approver.env"), "utf8"),
  );
  assert.equal(
    (await lstat(join(directory, "push-approver.env"))).mode & 0o777,
    0o600,
  );
  assert.deepEqual(Object.keys(approver), ["AIR_PUSH_APPROVER_SIGNING_KEY"]);
  assert.match(
    parseEnv(await readFile(join(directory, "push.env"), "utf8"))
      .AIR_PUSH_APPROVER_PUBLIC_KEY ?? "",
    /^[A-Za-z0-9+/]+=*$/,
    "the push role names the generated approver public key",
  );
  const policy = new RuntimeRoleEnvironments();
  await assert.rejects(
    policy.snapshot(directory, checkout, Repository),
    /Missing required variable/,
  );
  for (const [role, schema] of Object.entries(RuntimeRoleSchema)) {
    const file = join(directory, role + ".env");
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    const content = await readFile(file, "utf8");
    const values = parseEnv(content);
    assert.ok(schema.required.every((key) => Object.hasOwn(values, key)));
    const allowed = new Set<string>([...schema.required, ...schema.optional]);
    assert.ok(Object.keys(values).every((key) => allowed.has(key)));
    assert.equal(values.AIR_REPOSITORY, Repository);
    assert.equal(values.AIR_MODE, "lite");
    for (const key of Object.keys(Synthetic).filter((key) =>
      allowed.has(key),
    )) {
      if (!Object.hasOwn(values, key)) continue;
      assert.equal(values[key], "", key + " must not be guessed or copied");
    }
    const filled = content.replace(/^([A-Z_]+)=$/gm, (line, key: string) =>
      Object.hasOwn(Synthetic, key) ? key + "=" + Synthetic[key] : line,
    );
    await writeFile(file, filled);
  }
  const snapshot = await policy.snapshot(directory, checkout, Repository);
  assert.equal(snapshot.settings.repositoryId, 42);
  for (const role of Object.keys(RuntimeRoleSchema) as "poller"[])
    for (const key of HostPaths)
      assert.equal(snapshot.environment(role)[key], undefined, role + key);
  const before = await readFile(join(directory, "poller.env"), "utf8");
  await assert.rejects(
    new RuntimeRoleScaffold(checkout).create(directory, Repository),
    /already exists/,
  );
  assert.equal(await readFile(join(directory, "poller.env"), "utf8"), before);
});

test("rejects overlapping checkout, symlink paths, nonprivate parents and existing roots", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-scaffold-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  await mkdir(checkout, { mode: 0o700 });
  const scaffold = new RuntimeRoleScaffold(checkout);
  const existing = join(root, "existing");
  await mkdir(existing, { mode: 0o700 });
  await writeFile(join(existing, "sentinel"), "unchanged");
  await assert.rejects(scaffold.create(existing, Repository), /already exists/);
  assert.deepEqual(await readdir(existing), ["sentinel"]);
  assert.equal(await readFile(join(existing, "sentinel"), "utf8"), "unchanged");
  await assert.rejects(
    scaffold.create(join(checkout, "roles"), Repository),
    /separate/,
  );
  await assert.rejects(scaffold.create(root, Repository), /separate/);
  const link = join(root, "link");
  await symlink(existing, link);
  await assert.rejects(scaffold.create(link, Repository), /already exists/);
  await assert.rejects(
    scaffold.create(join(link, "roles"), Repository),
    /canonical/,
  );
  const unsafe = join(root, "unsafe");
  await mkdir(unsafe);
  await chmod(unsafe, 0o777);
  await assert.rejects(
    scaffold.create(join(unsafe, "roles"), Repository),
    /writable by others/,
  );
  assert.deepEqual(await readdir(checkout), []);
  assert.deepEqual(await readdir(unsafe), []);
});
