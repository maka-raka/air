import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import { ContainedOneShot } from "./contained-one-shot.js";
import { OneShot } from "./runtime-compose-plan.js";

const Settings = {
  project: `air-${"a".repeat(24)}`,
  dockerSocket: "/var/run/docker.sock",
  path: "/usr/bin",
  home: "/tmp",
};

test("runs the service from a private plan and removes it afterwards", async () => {
  // Arrange
  const calls: { args: readonly string[]; input?: Buffer; plan: string }[] = [];
  let planFile = "";
  const oneShot = new ContainedOneShot(Settings, async (args, input) => {
    planFile = args[args.indexOf("--file") + 1];
    assert.equal((await stat(planFile)).mode & 0o777, 0o600);
    calls.push({ args, input, plan: await readFile(planFile, "utf8") });
    return Buffer.from("out");
  });

  // Act
  const output = await oneShot.run(
    "{}",
    OneShot.Approval,
    ["x"],
    Buffer.from("in"),
  );

  // Assert
  assert.equal(output.toString(), "out");
  assert.deepEqual(calls[0].args.slice(0, 5), [
    "compose",
    "--env-file",
    "/dev/null",
    "--project-name",
    Settings.project,
  ]);
  assert.deepEqual(calls[0].args.slice(-6), [
    "run",
    "--rm",
    "--no-deps",
    "-T",
    "push-approval",
    "x",
  ]);
  assert.equal(calls[0].input?.toString(), "in");
  assert.equal(calls[0].plan, "{}");
  await assert.rejects(stat(planFile), /ENOENT/);
});

test("refuses an unexpected project name", () => {
  // Act
  const create = () =>
    new ContainedOneShot({ ...Settings, project: "other" }, async () =>
      Buffer.alloc(0),
    );

  // Assert
  assert.throws(create, /project name/);
});
