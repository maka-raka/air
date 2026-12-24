import assert from "node:assert/strict";
import { test } from "node:test";
import { DockerEngineSocketProbe } from "./docker-engine-socket-probe.js";

const settings = {
  dockerSocket: "/Users/operator/.docker/run/docker.sock",
  engineSocket: "/var/run/docker.sock",
  image: `ghcr.io/maka-raka/air@sha256:${"c".repeat(64)}`,
  path: "/usr/bin:/bin",
  home: "/Users/operator",
};

test("asks a hardened throwaway container for the socket's group", async () => {
  // Arrange
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const probe = new DockerEngineSocketProbe(settings, async (args, env) => {
    calls.push({ args, env });
    return "0 socket\n";
  });

  // Act
  const group = await probe.group();

  // Assert
  assert.equal(group, 0);
  const [{ args, env }] = calls;
  assert.deepEqual(args.slice(0, 3), [
    "--host",
    `unix://${settings.dockerSocket}`,
    "run",
  ]);
  for (const flag of ["--rm", "--read-only", "none", "ALL", "never"])
    assert.ok(args.includes(flag), flag);
  assert.ok(
    args.includes(
      "type=bind,source=/var/run/docker.sock,target=/run/docker.sock,readonly",
    ),
  );
  assert.ok(args.includes(settings.image));
  assert.deepEqual(env, { PATH: settings.path, HOME: settings.home });
});

test("reads a Linux docker group", async () => {
  // Arrange
  const probe = new DockerEngineSocketProbe(settings, async () => "988 socket");

  // Act
  const group = await probe.group();

  // Assert
  assert.equal(group, 988);
});

test("refuses an answer that is not a socket or not a group", async () => {
  // Arrange
  const answers = ["0 regular file", "socket", "-1 socket", "01 socket", ""];

  // Act
  const results = answers.map((answer) =>
    new DockerEngineSocketProbe(settings, async () => answer).group(),
  );

  // Assert
  for (const result of results) await assert.rejects(result, /not a socket/);
});

test("hides Docker errors and refuses unsafe settings", async () => {
  // Arrange
  const failing = new DockerEngineSocketProbe(settings, async () => {
    throw new Error("raw docker output with details");
  });

  // Act
  const probing = failing.group();
  const unsafe = [
    () =>
      new DockerEngineSocketProbe({ ...settings, engineSocket: "docker.sock" }),
    () =>
      new DockerEngineSocketProbe({
        ...settings,
        dockerSocket: "/a/../b.sock",
      }),
    () => new DockerEngineSocketProbe({ ...settings, image: "air:latest" }),
  ];

  // Assert
  await assert.rejects(
    probing,
    /^Error: Docker engine socket is unavailable to containers$/,
  );
  for (const create of unsafe) assert.throws(create);
});
