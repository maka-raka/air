import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RuntimeRole } from "../../application/supervise-runtime.js";
import type { RuntimeRoleVars } from "./runtime-compose-plan.js";
import { RuntimeSecretStage } from "./runtime-secret-stage.js";

const base = { AIR_REPOSITORY: "example/demo", AIR_MODE: "lite" };
const roles: RuntimeRoleVars = {
  [RuntimeRole.Push]: {
    ...base,
    AIR_PUSH_READ_TOKEN: "push",
    AIR_GITHUB_APP_PRIVATE_KEY_PEM: "pem\n",
  },
  [RuntimeRole.Command]: {
    ...base,
    AIR_AGENT_TOKEN: "agent",
    AIR_AGENT_SIGNING_KEY: "key",
  },
  [RuntimeRole.Ui]: { ...base, AIR_UI_TOKEN: "ui" },
  [RuntimeRole.Poller]: {
    ...base,
    AIR_GITHUB_TOKEN: "github",
    AIR_OPERATOR_SIGNING_KEY: "operator",
  },
  [RuntimeRole.Queue]: {
    ...base,
    AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "checkout",
    CLAUDE_CODE_OAUTH_TOKEN: "",
  },
};

async function parent(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-stage-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("stages only each role's credentials, readable through the mount", async (t) => {
  // Arrange
  const stage = new RuntimeSecretStage(await parent(t));

  // Act
  const staged = await stage.stage(roles);

  // Assert
  assert.equal((await stat(staged.directory)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(join(staged.directory, "push"))).sort(), [
    "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
    "AIR_PUSH_READ_TOKEN",
  ]);
  assert.deepEqual(await readdir(join(staged.directory, "queue")), [
    "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
  ]);
  const pem = join(staged.directory, "push", "AIR_GITHUB_APP_PRIVATE_KEY_PEM");
  assert.equal(await readFile(pem, "utf8"), "pem\n");
  assert.equal((await stat(pem)).mode & 0o777, 0o644);
  assert.equal(
    (await stat(join(staged.directory, "push"))).mode & 0o777,
    0o700,
  );
  assert.ok(
    !(await readdir(join(staged.directory, "ui"))).includes("AIR_REPOSITORY"),
  );
});

test("removes the staged directory on request", async (t) => {
  // Arrange
  const root = await parent(t);
  const staged = await new RuntimeSecretStage(root).stage(roles);

  // Act
  await staged.remove();

  // Assert
  assert.deepEqual(await readdir(root), []);
});

test("refuses a relative parent", () => {
  // Act
  const create = () => new RuntimeSecretStage("secrets");

  // Assert
  assert.throws(create, /absolute/);
});

test("preflight passes on a missing or clean parent and refuses leftovers", async (t) => {
  // Arrange
  const root = await parent(t);
  await chmod(root, 0o700);
  const stage = new RuntimeSecretStage(root);
  const missing = new RuntimeSecretStage(join(root, "absent"));

  // Act
  await missing.requireNoneStaged();
  await stage.requireNoneStaged();
  const staged = await stage.stage(roles);

  // Assert
  await assert.rejects(stage.requireNoneStaged(), /remain/);
  await staged.remove();
  await stage.requireNoneStaged();
});

test("preflight refuses a parent others can read", async (t) => {
  // Arrange
  const root = await parent(t);
  await chmod(root, 0o755);

  // Act
  const check = new RuntimeSecretStage(root).requireNoneStaged();

  // Assert
  await assert.rejects(check, /private/);
});
