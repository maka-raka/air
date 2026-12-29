import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeSecretDirectory } from "./runtime-secret-directory.js";

async function directory(t: test.TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "air-secrets-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("reads one variable per file, keeping each value exactly", async (t) => {
  // Arrange
  const root = await directory(t);
  await writeFile(join(root, "AIR_PUSH_READ_TOKEN"), "token");
  await writeFile(join(root, "AIR_GITHUB_APP_PRIVATE_KEY_PEM"), "pem\n");

  // Act
  const secrets = await new RuntimeSecretDirectory(root).read();

  // Assert
  assert.deepEqual(secrets, {
    AIR_GITHUB_APP_PRIVATE_KEY_PEM: "pem\n",
    AIR_PUSH_READ_TOKEN: "token",
  });
});

test("an absent directory holds no secrets", async (t) => {
  // Arrange
  const root = await directory(t);

  // Act
  const secrets = await new RuntimeSecretDirectory(join(root, "none")).read();

  // Assert
  assert.deepEqual(secrets, {});
});

test("refuses names that are not variables", async (t) => {
  // Arrange
  const root = await directory(t);
  await writeFile(join(root, "push_read_token"), "token");

  // Act
  const reading = new RuntimeSecretDirectory(root).read();

  // Assert
  await assert.rejects(reading, /not named as a variable/);
});

test("refuses directories and symbolic links", async (t) => {
  // Arrange
  const nested = await directory(t);
  await mkdir(join(nested, "AIR_NESTED"));
  const linked = await directory(t);
  await writeFile(join(linked, "target"), "token");
  await symlink(join(linked, "target"), join(linked, "AIR_LINKED"));

  // Act: each read starts only when its assertion awaits it, so neither
  // rejection is ever unobserved.
  const readNested = () => new RuntimeSecretDirectory(nested).read();
  const readLinked = () => new RuntimeSecretDirectory(linked).read();

  // Assert
  await assert.rejects(readNested, /regular file/);
  await assert.rejects(readLinked, /not named as a variable|regular file/);
});

test("refuses an oversized secret", async (t) => {
  // Arrange
  const root = await directory(t);
  await writeFile(join(root, "AIR_TOKEN"), "x".repeat(65_537));

  // Act
  const reading = new RuntimeSecretDirectory(root).read();

  // Assert
  await assert.rejects(reading, /too large/);
});
