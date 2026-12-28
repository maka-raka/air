import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import type { BrokerAgentDockerOptions } from "./docker-broker-agent-runtime.js";
import { ManagedBrokerSession } from "./managed-broker-session.js";

const image = `ghcr.io/maka-raka/air-agent@sha256:${"b".repeat(64)}`;
const lock = {
  schemaVersion: 1 as const,
  project: { name: `air-${"a".repeat(24)}`, repository: "fixture/project" },
  release: {
    release: "v1.2.3",
    commit: "a".repeat(40),
    runtime: "runtime",
    agent: image,
  },
};
const base: Omit<BrokerAgentDockerOptions, "commandSocket"> = {
  composeFile: "/untrusted/compose.yaml",
  dockerSocket: "/var/run/docker.sock",
  egressNetwork: "air-egress",
  egressProxy: "http://172.30.42.2:3128",
  pushSocket: "/trusted/push.sock",
  repository: "Fixture/Project",
  login: "agent",
  repositoryId: 42,
  anthropicApiKey: "fixture-model-secret",
  claudeOAuthToken: "",
  path: "/usr/bin",
  home: "/trusted/home",
};

test("materializes a private verified plan and checks the local digest without passing credentials", async () => {
  const calls: string[] = [];
  const session = await new ManagedBrokerSession(
    async (args, env) => {
      calls.push("inspect");
      assert.deepEqual(args, [
        "--host",
        "unix:///var/run/docker.sock",
        "image",
        "inspect",
        "--format",
        "{{json .RepoDigests}}",
        image,
      ]);
      assert.deepEqual(env, { PATH: base.path, HOME: base.home });
      return JSON.stringify([image]);
    },
    async () => {
      calls.push("egress");
    },
  ).open(lock, base);
  try {
    assert.deepEqual(calls, ["egress", "inspect"]);
    assert.equal(session.docker.managedProject, lock.project.name);
    assert.notEqual(session.docker.composeFile, base.composeFile);
    const info = await stat(session.docker.composeFile);
    assert.equal(info.mode & 0o777, 0o600);
    const text = await readFile(session.docker.composeFile, "utf8");
    assert.ok(!text.includes(base.anthropicApiKey));
    const plan = JSON.parse(text);
    assert.equal(plan.services["broker-agent"].image, image);
    assert.equal(plan.name, lock.project.name);
  } finally {
    await session.close();
  }
  await assert.rejects(stat(session.docker.composeFile));
});

test("fails closed on origin mismatch, unsafe egress or missing local digest", async () => {
  const ok = async () => {};
  const unexpected = async () => {
    assert.fail("unexpected image inspection");
  };
  await assert.rejects(
    new ManagedBrokerSession(unexpected, ok).open(lock, {
      ...base,
      repository: "other/repo",
    }),
    /origin differs/,
  );
  await assert.rejects(
    new ManagedBrokerSession(unexpected, async () => {
      throw new Error("unsafe network");
    }).open(lock, base),
    /unsafe network/,
  );
  for (const raw of ["null", "[]", "invalid", JSON.stringify(["different"])]) {
    await assert.rejects(
      new ManagedBrokerSession(async () => raw, ok).open(lock, base),
      /not available by digest/,
    );
  }
  await assert.rejects(
    new ManagedBrokerSession(async () => {
      throw new Error("private output");
    }, ok).open(lock, base),
    /not available by digest/,
  );
});

test("read-only preflight requires both verified images without materializing a plan", async () => {
  const runtime = `ghcr.io/maka-raka/air@sha256:${"c".repeat(64)}`;
  const candidate = { ...lock, release: { ...lock.release, runtime } };
  const seen: string[] = [];
  const check = new ManagedBrokerSession(
    async (args) => {
      const reference = args.at(-1)!;
      seen.push(reference);
      return JSON.stringify([reference]);
    },
    async () => {},
  );
  await check.checkBoth(candidate, base);
  assert.deepEqual(seen, [image, runtime]);
  const missing = new ManagedBrokerSession(
    async (args) => JSON.stringify(args.at(-1) === image ? [image] : []),
    async () => {},
  );
  await assert.rejects(
    missing.checkBoth(candidate, base),
    /not available by digest/,
  );
});

test("materializes the plan its renderer gives, still after the same checks", async () => {
  // Arrange
  const calls: string[] = [];
  const contained = new ManagedBrokerSession(
    async () => {
      calls.push("inspect");
      return JSON.stringify([image]);
    },
    async () => {
      calls.push("egress");
    },
    (planned) =>
      JSON.stringify({ name: planned.project.name, contained: true }),
  );

  // Act
  const session = await contained.open(lock, base);

  // Assert
  try {
    assert.deepEqual(calls, ["egress", "inspect"]);
    const plan = JSON.parse(await readFile(session.docker.composeFile, "utf8"));
    assert.deepEqual(plan, { name: lock.project.name, contained: true });
  } finally {
    await session.close();
  }
});
