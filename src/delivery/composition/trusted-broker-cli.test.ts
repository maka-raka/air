import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  readTrustedBrokerConfig,
  runTrustedBroker,
  verifyTrustedBrokerDirectories,
} from "./trusted-broker-cli.js";

function environment(root: string) {
  return {
    AIR_REPOSITORY: "owner/project",
    AIR_PUSH_REPOSITORY_ID: "42",
    AIR_PUSH_READ_TOKEN: "reader",
    AIR_PUSH_QUARANTINE_DIR: join(root, "quarantine"),
    AIR_PUSH_APPROVAL_DIR: join(root, "approvals"),
    AIR_PUSH_SOCKET_DIR: join(root, "socket"),
    AIR_PUSH_INGRESS_DIR: join(root, "ingress"),
    AIR_OPERATOR_PUBLIC_KEY: generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64"),
    AIR_PUSH_APPROVER_PUBLIC_KEY: generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64"),
    AIR_GITHUB_APP_ID: "13",
    AIR_GITHUB_APP_INSTALLATION_ID: "17",
    AIR_GITHUB_APP_PRIVATE_KEY_PEM: "fixture",
  };
}

async function withDirectories(
  run: (env: ReturnType<typeof environment>) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "air-broker-config-")),
  );
  try {
    const env = environment(root);
    for (const path of [
      env.AIR_PUSH_QUARANTINE_DIR,
      env.AIR_PUSH_APPROVAL_DIR,
      env.AIR_PUSH_SOCKET_DIR,
      env.AIR_PUSH_INGRESS_DIR,
    ])
      await mkdir(path, { mode: 0o700 });
    await run(env);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("readTrustedBrokerConfig", () => {
  it("requires branch integrity configuration in lite", () => {
    const env = { ...environment(tmpdir()), AIR_MODE: "lite" };
    assert.throws(() => readTrustedBrokerConfig(env), /AIR_LITE_TRUSTED_HEAD/);
    const config = readTrustedBrokerConfig({
      ...env,
      AIR_LITE_TRUSTED_HEAD: "a".repeat(40),
      AIR_LITE_INTEGRITY_FILE: "/trusted/checkpoint",
    });
    assert.deepEqual(config.runtime.integrity, {
      baseline: "a".repeat(40),
      file: "/trusted/checkpoint",
    });
  });
  it("binds both the runtime and listener to the same explicit repository", () => {
    const env = environment(tmpdir());
    const config = readTrustedBrokerConfig(env);
    assert.equal(config.runtime.owner, "owner");
    assert.equal(config.runtime.repo, "project");
    assert.equal(config.runtime.repositoryId, 42);
    assert.equal(config.socket.repositoryId, 42);
    assert.equal(config.runtime.readToken, env.AIR_PUSH_READ_TOKEN);
    assert.equal(config.runtime.appId, 13);
    assert.equal(config.runtime.installationId, 17);
    assert.equal(config.socket.socketDirectory, env.AIR_PUSH_SOCKET_DIR);
  });

  for (const name of Object.keys(environment(tmpdir())))
    it(`requires ${name}`, () => {
      assert.throws(() =>
        readTrustedBrokerConfig({ ...environment(tmpdir()), [name]: "" }),
      );
    });

  for (const value of ["0", "-1", "1e2", "1.2", "9007199254740992"])
    it(`rejects repository ID ${value}`, () => {
      assert.throws(
        () =>
          readTrustedBrokerConfig({
            ...environment(tmpdir()),
            AIR_PUSH_REPOSITORY_ID: value,
          }),
        /Invalid AIR_PUSH_REPOSITORY_ID/,
      );
    });

  it("refuses an operator signing key", () => {
    assert.throws(
      () =>
        readTrustedBrokerConfig({
          ...environment(tmpdir()),
          AIR_OPERATOR_SIGNING_KEY: "secret",
        }),
      /Broker must not hold AIR_OPERATOR_SIGNING_KEY/,
    );
  });

  it("refuses the push approver signing key", () => {
    // Arrange
    const env = {
      ...environment(tmpdir()),
      AIR_PUSH_APPROVER_SIGNING_KEY: "secret",
    };

    // Act
    const read = () => readTrustedBrokerConfig(env);

    // Assert
    assert.throws(read, /Broker must not hold AIR_PUSH_APPROVER_SIGNING_KEY/);
  });

  for (const name of [
    "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
    "AIR_AGENT_CHECKOUT_TOKEN",
  ])
    it(`refuses checkout credential ${name}`, () => {
      assert.throws(
        () =>
          readTrustedBrokerConfig({
            ...environment(tmpdir()),
            [name]: "fixture",
          }),
        /Broker must not hold/,
      );
    });

  it("rejects relative and noncanonical paths", () => {
    for (const value of ["socket", "/tmp/../socket"])
      assert.throws(
        () =>
          readTrustedBrokerConfig({
            ...environment(tmpdir()),
            AIR_PUSH_SOCKET_DIR: value,
          }),
        /absolute normalized path/,
      );
  });
});

describe("trusted broker directories", () => {
  it("accepts separate private directories and honors an aborted startup", async () => {
    await withDirectories(async (env) => {
      const config = readTrustedBrokerConfig(env);
      await verifyTrustedBrokerDirectories(config);
      await runTrustedBroker(config, AbortSignal.abort());
    });
  });

  it("rejects a directory accessible to other users", async () => {
    await withDirectories(async (env) => {
      await chmod(env.AIR_PUSH_INGRESS_DIR, 0o755);
      await assert.rejects(
        verifyTrustedBrokerDirectories(readTrustedBrokerConfig(env)),
        /must be private/,
      );
    });
  });

  it("rejects a symlink to a private directory", async () => {
    await withDirectories(async (env) => {
      const alias = join(dirname(env.AIR_PUSH_SOCKET_DIR), "alias");
      await symlink(env.AIR_PUSH_INGRESS_DIR, alias);
      await assert.rejects(
        verifyTrustedBrokerDirectories(
          readTrustedBrokerConfig({ ...env, AIR_PUSH_INGRESS_DIR: alias }),
        ),
        /symlink/,
      );
    });
  });

  it("rejects duplicate and nested directories", async () => {
    await withDirectories(async (env) => {
      const child = join(env.AIR_PUSH_SOCKET_DIR, "private");
      await mkdir(child, { mode: 0o700 });
      for (const path of [env.AIR_PUSH_SOCKET_DIR, child])
        await assert.rejects(
          verifyTrustedBrokerDirectories(
            readTrustedBrokerConfig({ ...env, AIR_PUSH_INGRESS_DIR: path }),
          ),
          /must be separate/,
        );
    });
  });
});
