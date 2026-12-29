// ADR-0018 (#231): drives ContainerRuntimeServices against fixture contained
// roles on a real engine. Runs inside the runtime image as the queue would:
// the runtime user with the engine socket's group. Synthetic, --network none.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { ContainerRuntimeServices } from "/opt/air/dist/src/delivery/adapters/local/container-runtime-services.js";

const run = promisify(execFile);
const image = process.env.AIR_RUNTIME_IMAGE;
const project = "air-" + randomBytes(12).toString("hex");
const planFile = "/tmp/roles.json";
const socket = "/run/docker.sock";
const docker = (...args) =>
  run("docker", ["--host", `unix://${socket}`, ...args], { env: process.env });

// push: checks volume-init's work, then serves. command: exits 3 on stop.
// ui: never reports readiness.
const role = (name, extra = {}) => ({
  image,
  pull_policy: "never",
  network_mode: "none",
  read_only: true,
  tmpfs: ["/tmp"],
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  restart: "no",
  user: "1000:1000",
  environment: { AIR_MANAGED_REPOSITORY_ID: "42", FIXTURE_ROLE: name, ...extra },
  volumes: [{ type: "volume", source: "state", target: "/air/state" }],
  entrypoint: [
    "node",
    "--input-type=module",
    "-e",
    `
    import { statSync } from "node:fs";
    import { RuntimeWorkerChannel } from "/opt/air/dist/src/delivery/composition/runtime-worker-channel.js";
    const channel = new RuntimeWorkerChannel(process.env.FIXTURE_ROLE, ["--contained"]);
    const state = statSync("/air/state");
    if (state.uid !== 1000 || (state.mode & 0o777) !== 0o700) process.exit(9);
    await channel.run(async () => {
      if (!process.env.FIXTURE_SILENT) channel.ready();
      const timer = setInterval(() => {}, 1000);
      await new Promise((resolve) => channel.signal.addEventListener("abort", resolve));
      clearInterval(timer);
    });
    process.exitCode = Number(process.env.FIXTURE_EXIT ?? 0);
    `,
  ],
  healthcheck: { test: ["CMD", "test", "-f", "/tmp/air-ready"], interval: "1s", timeout: "3s", retries: 30 },
});

await writeFile(
  planFile,
  JSON.stringify({
    name: project,
    services: {
      "volume-init": {
        image,
        pull_policy: "never",
        network_mode: "none",
        read_only: true,
        user: "0:0",
        cap_drop: ["ALL"],
        cap_add: ["CHOWN"],
        restart: "no",
        entrypoint: ["sh", "-c", 'chown 0:0 "$$@" && chmod 700 "$$@" && chown 1000:1000 "$$@"', "volume-init", "/air/state"],
        volumes: [{ type: "volume", source: "state", target: "/air/state" }],
      },
      push: role("push"),
      command: role("command", { FIXTURE_EXIT: "3" }),
      ui: role("ui", { FIXTURE_SILENT: "1" }),
    },
    volumes: { state: {} },
  }),
  { mode: 0o600 },
);

const lifecycle = new ContainerRuntimeServices(
  {
    project,
    planFile,
    dockerSocket: socket,
    path: process.env.PATH,
    home: "/tmp",
    readyTimeoutMs: 15_000,
    stopTimeoutMs: 15_000,
  },
  { waitForDrain: async () => undefined },
);

try {
  const push = lifecycle.start("push");
  await push.ready;
  console.log("PASS: volume-init ran once; push became healthy");

  const command = lifecycle.start("command");
  await command.ready;
  await assert.rejects(command.stop(), /stop unconfirmed/);
  console.log("PASS: exit 3 after SIGTERM is not a confirmed stop");

  const ui = lifecycle.start("ui");
  await assert.rejects(ui.ready, /readiness unconfirmed/);
  console.log("PASS: a role without readiness is refused");

  await push.stop();
  await push.exited;
  const [state] = (await docker("inspect", "--format", "{{.State.ExitCode}} {{.State.OOMKilled}}", `${project}-push-1`)).stdout.trim().split(" ");
  assert.equal(state, "0");
  console.log("PASS: push stopped by SIGTERM with exit 0, never killed");

  // Ctrl+C in the operator's terminal signals the supervisor's whole process
  // group. A supervisor in its own group handles SIGINT, then stops the role:
  // its Docker CLI children must survive the signal to confirm the stop.
  const supervisor = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { ContainerRuntimeServices } from "/opt/air/dist/src/delivery/adapters/local/container-runtime-services.js";
      const lifecycle = new ContainerRuntimeServices(JSON.parse(process.env.FIXTURE_SETTINGS), { waitForDrain: async () => undefined });
      const push = lifecycle.start("push");
      await push.ready;
      const interrupted = new Promise((resolve) => process.once("SIGINT", resolve));
      console.log("ready");
      await interrupted;
      await push.stop();
      await push.exited;
      console.log("stopped");
      `,
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        FIXTURE_SETTINGS: JSON.stringify({
          project,
          planFile,
          dockerSocket: socket,
          path: process.env.PATH,
          home: "/tmp",
          readyTimeoutMs: 15_000,
          stopTimeoutMs: 15_000,
        }),
      },
    },
  );
  let output = "";
  supervisor.stdout.on("data", (chunk) => {
    output += chunk;
    if (output === "ready\n") process.kill(-supervisor.pid, "SIGINT");
  });
  const code = await new Promise((resolve) => supervisor.once("exit", resolve));
  assert.equal(code, 0);
  assert.equal(output, "ready\nstopped\n");
  console.log("PASS: a stop is confirmed after SIGINT reaches the supervisor's process group");
} finally {
  await docker("compose", "--project-name", project, "--file", planFile, "down", "--volumes", "--timeout", "5").catch(() => {
    console.error("cleanup failed");
    process.exitCode = 1;
  });
}
