import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import { DockerRuntimeInventory } from "./docker-runtime-inventory.js";
import { AgentContainerLabel } from "./docker-agent-runtime.js";

const enabled = process.env.AIR_RUNTIME_INVENTORY_INTEGRATION === "1";
const exec = promisify(execFile);
const socket = "/var/run/docker.sock";
const image = "air:egress-ci";
const ContainerId = /^[a-f0-9]{64}$/;

test(
  "real Docker inventory refuses retained state and drains only its own scope",
  { skip: !enabled, timeout: 120_000 },
  async (t) => {
    // Use only an explicitly selected local daemon. Do not inherit Docker
    // context, credentials, or arbitrary fixture environment variables.
    const path = process.env.PATH;
    const home = process.env.HOME;
    assert.ok(path);
    assert.ok(home);
    const repositoryId = randomInt(1_000_000, 2_000_000_000);
    const settings = { repositoryId, dockerSocket: socket, path, home };
    const docker = async (...args: string[]) =>
      (
        await exec("docker", ["--host", `unix://${socket}`, ...args], {
          env: { PATH: path, HOME: home },
          timeout: 15_000,
          maxBuffer: 64 * 1024,
        })
      ).stdout.trim();
    const inventory = new DockerRuntimeInventory(
      settings,
      undefined,
      undefined,
      undefined,
      100,
    );
    const foreignInventory = new DockerRuntimeInventory({
      ...settings,
      repositoryId: repositoryId + 1,
    });
    await inventory.requireEmpty();
    await foreignInventory.requireEmpty();

    const create = async (scope: number) => {
      const id = await docker(
        "create",
        "--pull",
        "never",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--label",
        `${AgentContainerLabel.BrokerRepository}=${scope}`,
        "--entrypoint",
        "node",
        image,
        "-e",
        "setInterval(() => {}, 1000)",
      );
      assert.match(id, ContainerId);
      t.after(async () => {
        await docker("rm", "-fv", id);
      });
      return id;
    };
    const state = (id: string) =>
      docker("inspect", "--format", "{{.State.Status}}", id);

    // An unrelated live container must not block this repository's startup.
    const foreign = await create(repositoryId + 1);
    await docker("start", foreign);
    assert.equal(await state(foreign), "running");
    await inventory.requireEmpty();
    await inventory.waitForDrain();

    // Every retained state, including created and exited, blocks admission.
    const own = await create(repositoryId);
    assert.equal(await state(own), "created");
    await assert.rejects(inventory.requireEmpty(), /Retained runtime/);
    await assert.rejects(inventory.waitForDrain(), /Runtime drain timeout/);
    assert.equal(await state(own), "created");

    await docker("start", own);
    assert.equal(await state(own), "running");
    await assert.rejects(inventory.requireEmpty(), /Retained runtime/);
    await assert.rejects(inventory.waitForDrain(), /Runtime drain timeout/);
    assert.equal(await state(own), "running");

    await docker("pause", own);
    try {
      assert.equal(await state(own), "paused");
      await assert.rejects(inventory.requireEmpty(), /Retained runtime/);
      await assert.rejects(inventory.waitForDrain(), /Runtime drain timeout/);
      assert.equal(await state(own), "paused");
    } finally {
      await docker("unpause", own);
    }

    await docker("stop", "--time", "1", own);
    assert.equal(await state(own), "exited");
    await inventory.waitForDrain();
    await assert.rejects(inventory.requireEmpty(), /Retained runtime/);
    assert.equal(await state(foreign), "running");

    // A missing daemon is not evidence of an empty inventory.
    const unavailable = new DockerRuntimeInventory({
      ...settings,
      dockerSocket: `/tmp/air-inventory-missing-${repositoryId}.sock`,
    });
    await assert.rejects(
      unavailable.requireEmpty(),
      /Runtime inventory unavailable/,
    );
    await assert.rejects(
      unavailable.waitForDrain(),
      /Runtime inventory unavailable/,
    );
  },
);
