import assert from "node:assert/strict";
import { test } from "node:test";
import { BrokerComposePlan } from "./broker-compose-plan.js";

const lock = {
  schemaVersion: 1 as const,
  project: { name: `air-${"a".repeat(24)}`, repository: "example/demo" },
  release: {
    release: "v1.2.3",
    commit: "a".repeat(40),
    runtime: "runtime",
    agent: `ghcr.io/maka-raka/air-agent@sha256:${"b".repeat(64)}`,
  },
};

test("renders only pinned, isolated broker-only preview, without ambient secrets", () => {
  const rendered = new BrokerComposePlan().render(lock);
  const output = JSON.parse(rendered);
  assert.equal(output.name, lock.project.name);
  assert.deepEqual(Object.keys(output.services), ["broker-agent"]);
  const service = output.services["broker-agent"];
  assert.equal(service.image, lock.release.agent);
  assert.equal(service.pull_policy, "never");
  assert.equal(service.build, undefined);
  assert.equal(service.privileged, undefined);
  assert.equal(service.ports, undefined);
  assert.deepEqual(service.cap_drop, ["ALL"]);
  assert.deepEqual(service.security_opt, ["no-new-privileges:true"]);
  assert.deepEqual(service.dns, ["127.0.0.1"]);
  assert.deepEqual(service.networks, ["egress"]);
  assert.deepEqual(service.profiles, ["broker-only"]);
  assert.equal(output.networks.egress.external, true);
  assert.equal(service.environment.AIR_REPOSITORY, lock.project.repository);
  assert.equal(service.environment.AIR_AGENT_AUTH_MODE, "broker-only");
  assert.equal(service.environment.AIR_AGENT_SIGNING_KEY, undefined);
  assert.equal(service.environment.GH_TOKEN, undefined);
  assert.equal(service.environment.AIR_AGENT_TOKEN, undefined);
  assert.deepEqual(
    service.volumes.map((mount: { target: string }) => mount.target),
    ["/run/air-push.sock", "/run/air-command.sock"],
  );
  assert.ok(
    service.volumes.every(
      (mount: { read_only: boolean; bind: { create_host_path: boolean } }) =>
        mount.read_only && !mount.bind.create_host_path,
    ),
  );
});

test("refuses arbitrary project names, injected origin or mutable images", () => {
  const plan = new BrokerComposePlan();
  assert.throws(() =>
    plan.render({ ...lock, project: { ...lock.project, name: "air-other" } }),
  );
  assert.throws(() =>
    plan.render({
      ...lock,
      project: { ...lock.project, repository: "${AIR_REPOSITORY}" },
    }),
  );
  assert.throws(() =>
    plan.render({
      ...lock,
      release: { ...lock.release, agent: "air-agent:latest" },
    }),
  );
});
