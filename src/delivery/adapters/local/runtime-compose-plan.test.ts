import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeRole } from "../../application/supervise-runtime.js";
import {
  OneShot,
  RuntimeComposePlan,
  RuntimeSecrets,
  type RuntimeHost,
  type RuntimeRoleVars,
} from "./runtime-compose-plan.js";

const project = `air-${"a".repeat(24)}`;
const lock = {
  schemaVersion: 1 as const,
  project: { name: project, repository: "example/demo" },
  release: {
    release: "v1.2.3",
    commit: "a".repeat(40),
    runtime: `ghcr.io/maka-raka/air@sha256:${"c".repeat(64)}`,
    agent: `ghcr.io/maka-raka/air-agent@sha256:${"b".repeat(64)}`,
  },
};
const host: RuntimeHost = {
  repositoryId: 42,
  secretsDirectory: "/private/air/secrets",
  engineSocket: "/var/run/docker.sock",
  engineSocketGroup: 0,
};
const common = { AIR_REPOSITORY: "example/demo", AIR_MODE: "lite" };
const roles: RuntimeRoleVars = {
  [RuntimeRole.Push]: {
    ...common,
    AIR_PUSH_READ_TOKEN: "push-read",
    AIR_GITHUB_APP_PRIVATE_KEY_PEM: "push-pem",
    AIR_PUSH_SOCKET_DIR: "/host/push/socket",
  },
  [RuntimeRole.Command]: {
    ...common,
    AIR_AGENT_TOKEN: "agent-token",
    AIR_AGENT_SIGNING_KEY: "agent-key",
    AIR_COMMAND_SOCKET_ROOT: "/host/command",
  },
  [RuntimeRole.Ui]: {
    ...common,
    AIR_UI_TOKEN: "ui-token",
    AIR_UI_HOST: "127.0.0.1",
    AIR_UI_PORT: "7500",
  },
  [RuntimeRole.Poller]: {
    ...common,
    AIR_GITHUB_TOKEN: "poller-token",
    AIR_OPERATOR_SIGNING_KEY: "operator-key",
    AIR_AGENT_MODELS: '{"build":"$model"}',
  },
  [RuntimeRole.Queue]: {
    ...common,
    AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: "checkout-pem",
    ANTHROPIC_API_KEY: "model-key",
    AIR_BROKER_DOCKER_SOCKET: "/Users/operator/.docker/run/docker.sock",
  },
};
const credentials = Object.values(RuntimeSecrets)
  .flat()
  .map((name) => Object.values(roles).find((vars) => vars[name])?.[name])
  .filter((value): value is string => value !== undefined);

function render() {
  return JSON.parse(new RuntimeComposePlan().render(lock, roles, host));
}

test("starts every role contained, hardened and from the pinned runtime image", () => {
  // Arrange
  const expected = Object.values(RuntimeRole);

  // Act
  const plan = render();

  // Assert
  assert.equal(plan.name, project);
  assert.deepEqual(
    Object.keys(plan.services).sort(),
    [...expected, "volume-init"].sort(),
  );
  for (const role of expected) {
    const service = plan.services[role];
    assert.equal(service.image, lock.release.runtime);
    assert.equal(service.entrypoint.at(-1), "--contained");
    assert.equal(service.user, "1000:1000");
    assert.equal(service.read_only, true);
    assert.deepEqual(service.cap_drop, ["ALL"]);
    assert.equal(service.pull_policy, "never");
    assert.equal(service.restart, "no");
    assert.deepEqual(service.healthcheck.test, [
      "CMD",
      "test",
      "-f",
      "/tmp/air-ready",
    ]);
    assert.equal(service.environment.AIR_MANAGED_REPOSITORY_ID, "42");
    assert.equal(service.environment.HOME, "/tmp");
    assert.equal(service.privileged, undefined);
  }
});

test("only the queue learns the verified agent plan identity", () => {
  // Arrange
  const others = Object.values(RuntimeRole).filter(
    (role) => role !== RuntimeRole.Queue,
  );

  // Act
  const plan = render();

  // Assert
  const queue = plan.services.queue.environment;
  assert.equal(queue.AIR_MANAGED_PROJECT, project);
  assert.equal(queue.AIR_MANAGED_ORIGIN, "example/demo");
  assert.equal(queue.AIR_MANAGED_AGENT_IMAGE, lock.release.agent);
  for (const role of others)
    assert.equal(
      plan.services[role].environment.AIR_MANAGED_AGENT_IMAGE,
      undefined,
    );
});

test("credentials reach each role only as its own secret files", () => {
  // Arrange
  const serialized = new RuntimeComposePlan().render(lock, roles, host);

  // Act
  const plan = JSON.parse(serialized);

  // Assert
  for (const value of credentials)
    assert.ok(!serialized.includes(value), value);
  assert.deepEqual(
    plan.services.push.secrets.map((s: { target: string }) => s.target),
    ["AIR_PUSH_READ_TOKEN", "AIR_GITHUB_APP_PRIVATE_KEY_PEM"],
  );
  assert.deepEqual(
    plan.services.queue.secrets.map((s: { target: string }) => s.target),
    ["AIR_CHECKOUT_APP_PRIVATE_KEY_PEM", "ANTHROPIC_API_KEY"],
  );
  assert.deepEqual(plan.secrets.push_air_push_read_token, {
    file: "/private/air/secrets/push/AIR_PUSH_READ_TOKEN",
  });
  assert.equal(plan.services["volume-init"].secrets, undefined);
});

test("host paths become volume paths; the console binds inside, publishes on localhost", () => {
  // Act
  const plan = render();

  // Assert
  assert.equal(
    plan.services.push.environment.AIR_PUSH_SOCKET_DIR,
    "/air/push/socket",
  );
  assert.equal(
    plan.services.command.environment.AIR_COMMAND_SOCKET_ROOT,
    "/air/command/sockets",
  );
  assert.equal(
    plan.services.queue.environment.AIR_PUSH_SOCKET_HOST,
    "/air/push/socket/push.sock",
  );
  assert.equal(
    plan.services.queue.environment.AIR_BROKER_DOCKER_SOCKET,
    "/run/docker.sock",
  );
  assert.equal(plan.services.ui.environment.AIR_UI_HOST, "0.0.0.0");
  assert.deepEqual(plan.services.ui.ports, ["127.0.0.1:7500:7500"]);
  assert.ok(!JSON.stringify(plan).includes("/host/"));
});

test("only the queue reaches the Docker API", () => {
  // Act
  const plan = render();

  // Assert
  for (const role of Object.values(RuntimeRole)) {
    const service = plan.services[role];
    const docker = service.volumes.filter(
      (v: { type: string }) => v.type === "bind",
    );
    const expected = role === RuntimeRole.Queue ? 1 : 0;
    assert.equal(docker.length, expected, role);
    assert.equal(
      service.group_add !== undefined,
      role === RuntimeRole.Queue,
      role,
    );
  }
  assert.deepEqual(plan.services.queue.group_add, ["0"]);
  assert.deepEqual(plan.services.queue.volumes.at(-1), {
    type: "bind",
    source: "/var/run/docker.sock",
    target: "/run/docker.sock",
    read_only: true,
    bind: { create_host_path: false },
  });
});

test("mounts follow least privilege", () => {
  // Act
  const plan = render();
  const mounts = (role: string) =>
    Object.fromEntries(
      plan.services[role].volumes
        .filter((v: { type: string }) => v.type === "volume")
        .map((v: { source: string; read_only: boolean }) => [
          v.source,
          v.read_only,
        ]),
    );

  // Assert
  assert.deepEqual(mounts("push"), {
    "push-socket": false,
    "push-ingress": false,
    "push-quarantine": false,
    "push-approvals": false,
    integrity: true,
  });
  assert.deepEqual(mounts("ui"), { state: true, launch: true, audit: true });
  assert.deepEqual(mounts("queue"), {
    "push-socket": true,
    "command-sockets": true,
    "command-control": true,
    launch: false,
  });
  assert.equal(mounts("command")["push-ingress"], undefined);
});

test("role values are literal to Compose", () => {
  // Act
  const plan = render();

  // Assert
  assert.equal(
    plan.services.poller.environment.AIR_AGENT_MODELS,
    '{"build":"$$model"}',
  );
});

test("volume-init owns every volume as root with only CHOWN and no network", () => {
  // Act
  const init = render().services["volume-init"];

  // Assert
  assert.equal(init.user, "0:0");
  assert.deepEqual(init.cap_add, ["CHOWN"]);
  assert.equal(init.network_mode, "none");
  assert.equal(init.volumes.length, 11);
  assert.match(
    init.entrypoint[2],
    /^chown 0:0 "\$\$@" && chmod 700 "\$\$@" && chown 1000:1000 "\$\$@"$/,
  );
});

test("the agent plan mounts only its own issue socket from external volumes", () => {
  // Act
  const plan = JSON.parse(new RuntimeComposePlan().renderAgent(lock));

  // Assert
  assert.deepEqual(Object.keys(plan.services), ["broker-agent"]);
  assert.deepEqual(plan.volumes, {
    "push-socket": { external: true, name: `${project}_push-socket` },
    "command-sockets": { external: true, name: `${project}_command-sockets` },
  });
  const [push, command] = plan.services["broker-agent"].volumes;
  assert.deepEqual(push.volume, { subpath: "push.sock" });
  assert.equal(
    command.volume.subpath,
    "issue-${AIR_AGENT_ISSUE:?set issue}/commands.sock",
  );
  assert.ok(push.read_only && command.read_only);
});

test("refuses a mutable runtime image and unsafe host facts", () => {
  // Arrange
  const plan = new RuntimeComposePlan();
  const mutable = {
    ...lock,
    release: { ...lock.release, runtime: "air:latest" },
  };

  // Act
  const renders = [
    () => plan.render(mutable, roles, host),
    () => plan.render(lock, roles, { ...host, repositoryId: 0 }),
    () => plan.render(lock, roles, { ...host, secretsDirectory: "relative" }),
    () => plan.render(lock, roles, { ...host, engineSocket: "/a/../b" }),
    () => plan.render(lock, roles, { ...host, engineSocketGroup: -1 }),
  ];

  // Assert
  for (const attempt of renders) assert.throws(attempt);
});

test("one-shot review mounts only the held subpath, read-only, with no network or secret", () => {
  // Arrange
  const plan = new RuntimeComposePlan();

  // Act
  const rendered = JSON.parse(
    plan.renderOneShot(lock, OneShot.Review, {
      repositoryId: 42,
      approverPublicKey: "approver-public",
    }),
  );

  // Assert
  const service = rendered.services["push-review"];
  assert.equal(service.network_mode, "none");
  assert.equal(service.read_only, true);
  assert.deepEqual(service.cap_drop, ["ALL"]);
  assert.equal(service.user, "1000:1000");
  assert.equal(service.secrets, undefined);
  assert.deepEqual(service.volumes, [
    {
      type: "volume",
      source: "push-quarantine",
      target: "/air/push/review/held",
      read_only: true,
      volume: { subpath: "held" },
    },
  ]);
  assert.equal(service.environment.AIR_PUSH_APPROVER_PUBLIC_KEY, undefined);
  assert.deepEqual(rendered.volumes, {
    "push-quarantine": { external: true, name: `${project}_push-quarantine` },
  });
});

test("one-shot approval writes only the approvals volume and holds only the public key", () => {
  // Arrange
  const plan = new RuntimeComposePlan();

  // Act
  const rendered = JSON.parse(
    plan.renderOneShot(lock, OneShot.Approval, {
      repositoryId: 42,
      approverPublicKey: "approver-public",
    }),
  );

  // Assert
  const service = rendered.services["push-approval"];
  assert.equal(service.network_mode, "none");
  assert.deepEqual(service.volumes, [
    {
      type: "volume",
      source: "push-approvals",
      target: "/air/push/approvals",
      read_only: false,
    },
  ]);
  assert.deepEqual(Object.keys(service.environment).sort(), [
    "AIR_PUSH_APPROVAL_DIR",
    "AIR_PUSH_APPROVER_PUBLIC_KEY",
    "AIR_PUSH_REPOSITORY_ID",
    "HOME",
  ]);
  assert.deepEqual(rendered.volumes, {
    "push-approvals": { external: true, name: `${project}_push-approvals` },
  });
});
