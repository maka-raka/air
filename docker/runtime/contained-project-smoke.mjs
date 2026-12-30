// ADR-0018 (#231): the supervisor's side of the contained project against a
// real engine. ContainedRuntimeProject stages synthetic secrets and renders
// the real roles plan; ContainerRuntimeServices starts the real push broker.
// The other roles need live GitHub credentials, so the acceptance run covers
// them. Credential-free.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ContainedRuntimeProject } from "/opt/air/dist/src/delivery/composition/contained-runtime-project.js";
import { RuntimeSecretStage } from "/opt/air/dist/src/delivery/adapters/local/runtime-secret-stage.js";

const image = process.env.AIR_RUNTIME_IMAGE;
const work = process.env.AIR_SMOKE_WORK;
const group = Number(process.env.AIR_SMOKE_SOCKET_GROUP);
const socket = "/run/docker.sock";
const docker = (...args) =>
  execFileSync("docker", ["--host", `unix://${socket}`, ...args], { encoding: "utf8" });
// A locally built image has no registry digest; the plan names a pinned one
// and is pointed at the local build after rendering.
const pinned = "ghcr.io/maka-raka/air@sha256:" + "0".repeat(64);
const lock = {
  schemaVersion: 1,
  project: { name: "air-" + randomBytes(12).toString("hex"), repository: "fixture/project" },
  release: { release: "v0.0.0", commit: "a".repeat(40), runtime: pinned,
    agent: "ghcr.io/maka-raka/air-agent@sha256:" + "0".repeat(64) },
};
const publicKey = () => generateKeyPairSync("ed25519").publicKey
  .export({ format: "der", type: "spki" }).toString("base64");
const operator = publicKey();
const approver = publicKey();
const base = { AIR_REPOSITORY: "fixture/project", AIR_MODE: "lite", AIR_LITE_TRUSTED_HEAD: "a".repeat(40) };
const token = "fixture-read-token-" + randomBytes(8).toString("hex");
const vars = {
  push: { ...base, AIR_OPERATOR_PUBLIC_KEY: operator, AIR_PUSH_APPROVER_PUBLIC_KEY: approver,
    AIR_PUSH_REPOSITORY_ID: "42",
    AIR_GITHUB_APP_ID: "1", AIR_GITHUB_APP_INSTALLATION_ID: "2",
    AIR_PUSH_READ_TOKEN: token, AIR_GITHUB_APP_PRIVATE_KEY_PEM: "fixture-pem" },
  command: { ...base, AIR_AGENT_TOKEN: "fixture-agent" },
  ui: { ...base, AIR_UI_TOKEN: "fixture-ui", AIR_UI_HOST: "127.0.0.1" },
  poller: { ...base, AIR_GITHUB_TOKEN: "fixture-poller" },
  queue: { ...base, ANTHROPIC_API_KEY: "fixture-model" },
};
const snapshot = {
  settings: { repository: "fixture/project", repositoryId: 42, dockerSocket: socket },
  environment: (role) => ({ ...vars[role] }),
};
const host = { dockerSocket: socket, path: process.env.PATH, home: "/tmp" };

// Each start stages its own secrets and renders a fresh plan, as the CLI does.
async function prepare() {
  const prepared = await new ContainedRuntimeProject(lock, snapshot, host, async () => group)
    .prepare(work, { waitForDrain: async () => undefined });
  const [staged] = await readdir(work);
  const plan = join(work, staged, "compose.json");
  await writeFile(plan, (await readFile(plan, "utf8")).replaceAll(pinned, image));
  assert.ok(!(await readFile(plan, "utf8")).includes(token));
  return { prepared, plan };
}

let { prepared, plan } = await prepare();
console.log("PASS: secrets staged, plan rendered without credentials");

const compose = (...args) =>
  docker("compose", "--env-file", "/dev/null", "--project-name", lock.project.name, "--file", plan, ...args);
const push = prepared.lifecycle.start("push");
try {
  await push.ready;
  console.log("PASS: volume-init ran; the real push broker became healthy");
  const id = compose("ps", "--quiet", "push").trim();
  // The owner is the host's on Linux and the container user's on Docker
  // Desktop (ADR-0018 §6); the mode and the read hold on both.
  assert.equal(
    docker("exec", id, "sh", "-c", 'stat -c %a /run/secrets/AIR_PUSH_READ_TOKEN && id -u && cat /run/secrets/AIR_PUSH_READ_TOKEN').trim(),
    `644\n1000\n${token}`,
  );
  assert.ok(!docker("inspect", id).includes(token));
  console.log("PASS: the secret is a read-only file in the role, absent from its configuration");
  await prepared.remove();
  await new RuntimeSecretStage(work).requireNoneStaged();
  console.log("PASS: staged secrets removed after readiness");
  await push.stop();
  await push.exited;
  console.log("PASS: push stopped by SIGTERM with exit 0, never killed");

  // A restart keeps the volumes, which the runtime user owns by now.
  ({ prepared, plan } = await prepare());
  const again = prepared.lifecycle.start("push");
  await again.ready;
  await prepared.remove();
  await again.stop();
  await again.exited;
  console.log("PASS: volume-init and push restarted on the kept volumes");
} finally {
  await prepared.remove();
  docker("compose", "--project-name", lock.project.name, "down", "--volumes", "--timeout", "5");
}
