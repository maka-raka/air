import { isAbsolute, join, resolve } from "node:path";
import type { RuntimeLock } from "../../application/setup-runtime.js";
import { RuntimeRole } from "../../application/supervise-runtime.js";
import {
  BrokerComposePlan,
  type AgentPlanLock,
  type AgentSocketMount,
} from "./broker-compose-plan.js";
import {
  ContainedAgentPlan,
  ContainedFlag,
  ContainedPaths,
} from "./runtime-contained.js";

type Vars = Readonly<Record<string, string>>;
export type RuntimeRoleVars = Readonly<Record<RuntimeRole, Vars>>;

/** Host facts the plan can't derive from the lock or the role files. */
export type RuntimeHost = Readonly<{
  repositoryId: number;
  /** Private 0700 directory holding <role>/<VARIABLE> secret files. */
  secretsDirectory: string;
  /** The engine's Docker API socket, as the engine sees it. */
  engineSocket: string;
  /** Group that may use the engine socket inside the queue container. */
  engineSocketGroup: number;
}>;

const RuntimeImage = /^ghcr\.io\/maka-raka\/air@sha256:[0-9a-f]{64}$/;
const Entrypoints: Readonly<Record<RuntimeRole, string>> = {
  [RuntimeRole.Push]: "trusted-broker-cli.js",
  [RuntimeRole.Command]: "trusted-command-broker-service-cli.js",
  [RuntimeRole.Ui]: "console.js",
  [RuntimeRole.Poller]: "local.js",
  [RuntimeRole.Queue]: "trusted-broker-queue-cli.js",
};
const EntrypointDirectory = "/opt/air/dist/src/delivery/composition";

/** Trusted one-shot services the operator host runs (ADR-0019 §3). */
export const OneShot = {
  Review: "push-review",
  Approval: "push-approval",
} as const;
export type OneShot = (typeof OneShot)[keyof typeof OneShot];
export type OneShotSettings = Readonly<{
  repositoryId: number;
  approverPublicKey: string;
}>;
const ReviewRoot = "/air/push/review";
const HeldSubpath = "held";
const RuntimeUser = 1000;
const VolumeInit = "volume-init";
const Agent = "broker-agent";
const ContainerSocket = "/run/docker.sock";
const AnyAddress = "0.0.0.0";
const LocalAddress = "127.0.0.1";
const DefaultUiPort = "7420";
// The image's home is on the read-only root; tools that write there (the
// Docker CLI's config) get the role's tmpfs instead.
const ContainedHome = "/tmp";
const ReadOnly = true;
const Writable = false;

/** Container paths of the project's named volumes (ADR-0018 §3). */
const Volume = {
  PushSocket: { name: "push-socket", path: "/air/push/socket" },
  PushIngress: { name: "push-ingress", path: "/air/push/ingress" },
  PushQuarantine: { name: "push-quarantine", path: "/air/push/quarantine" },
  PushApprovals: { name: "push-approvals", path: "/air/push/approvals" },
  CommandSockets: { name: "command-sockets", path: "/air/command/sockets" },
  CommandControl: { name: "command-control", path: "/air/command/control" },
  CommandAudit: { name: "command-audit", path: "/air/command/audit" },
  State: { name: "state", path: "/air/state" },
  Launch: { name: "launch", path: "/air/launch" },
  Audit: { name: "audit", path: "/air/audit" },
  Integrity: { name: "integrity", path: "/air/integrity" },
} as const;
type Volume = (typeof Volume)[keyof typeof Volume];
type Mount = readonly [Volume, boolean];

const AuditFile = "audit.jsonl";
const CheckpointFile = "checkpoint.json";
const IntegrityFile = join(Volume.Integrity.path, CheckpointFile);

/** Least-privilege mounts per role (ADR-0018 §4). */
const Mounts: Readonly<Record<RuntimeRole, readonly Mount[]>> = {
  [RuntimeRole.Push]: [
    [Volume.PushSocket, Writable],
    [Volume.PushIngress, Writable],
    [Volume.PushQuarantine, Writable],
    [Volume.PushApprovals, Writable],
    [Volume.Integrity, ReadOnly],
  ],
  [RuntimeRole.Command]: [
    [Volume.CommandSockets, Writable],
    [Volume.CommandControl, Writable],
    [Volume.CommandAudit, Writable],
    [Volume.Integrity, ReadOnly],
  ],
  [RuntimeRole.Ui]: [
    [Volume.State, ReadOnly],
    [Volume.Launch, ReadOnly],
    [Volume.Audit, ReadOnly],
  ],
  [RuntimeRole.Poller]: [
    [Volume.State, Writable],
    [Volume.Launch, Writable],
    [Volume.Audit, Writable],
    [Volume.Integrity, Writable],
  ],
  [RuntimeRole.Queue]: [
    [Volume.PushSocket, ReadOnly],
    [Volume.CommandSockets, ReadOnly],
    [Volume.CommandControl, ReadOnly],
    [Volume.Launch, Writable],
  ],
};

/** Paths in the role files are host paths; contained roles use volumes. */
const Paths: Readonly<Record<RuntimeRole, Vars>> = {
  [RuntimeRole.Push]: {
    AIR_PUSH_SOCKET_DIR: Volume.PushSocket.path,
    AIR_PUSH_INGRESS_DIR: Volume.PushIngress.path,
    AIR_PUSH_QUARANTINE_DIR: Volume.PushQuarantine.path,
    AIR_PUSH_APPROVAL_DIR: Volume.PushApprovals.path,
    AIR_LITE_INTEGRITY_FILE: IntegrityFile,
  },
  [RuntimeRole.Command]: {
    AIR_COMMAND_SOCKET_ROOT: Volume.CommandSockets.path,
    AIR_COMMAND_CONTROL_DIR: Volume.CommandControl.path,
    AIR_AUDIT_LOG: join(Volume.CommandAudit.path, AuditFile),
    AIR_LITE_INTEGRITY_FILE: IntegrityFile,
  },
  [RuntimeRole.Ui]: {
    AIR_STATE_DIR: Volume.State.path,
    AIR_LAUNCH_DIR: Volume.Launch.path,
    AIR_AUDIT_LOG: join(Volume.Audit.path, AuditFile),
    AIR_UI_HOST: AnyAddress,
  },
  [RuntimeRole.Poller]: {
    AIR_STATE_DIR: Volume.State.path,
    AIR_LAUNCH_DIR: Volume.Launch.path,
    AIR_AUDIT_LOG: join(Volume.Audit.path, AuditFile),
    AIR_LITE_INTEGRITY_FILE: IntegrityFile,
  },
  [RuntimeRole.Queue]: {
    AIR_PUSH_SOCKET_HOST: join(Volume.PushSocket.path, "push.sock"),
    AIR_COMMAND_SOCKET_ROOT: Volume.CommandSockets.path,
    AIR_COMMAND_CONTROL_DIR: Volume.CommandControl.path,
    AIR_LAUNCH_DIR: Volume.Launch.path,
    AIR_BROKER_DOCKER_SOCKET: ContainerSocket,
  },
};

/** Credentials reach a role only as secret files (ADR-0018 §6). */
export const RuntimeSecrets: Readonly<Record<RuntimeRole, readonly string[]>> =
  {
    [RuntimeRole.Push]: [
      "AIR_PUSH_READ_TOKEN",
      "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
    ],
    [RuntimeRole.Command]: ["AIR_AGENT_TOKEN", "AIR_AGENT_SIGNING_KEY"],
    [RuntimeRole.Ui]: ["AIR_UI_TOKEN"],
    [RuntimeRole.Poller]: ["AIR_GITHUB_TOKEN", "AIR_OPERATOR_SIGNING_KEY"],
    [RuntimeRole.Queue]: [
      "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ],
  };

const Hardened = {
  read_only: true,
  tmpfs: ["/tmp"],
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  init: true,
  pull_policy: "never",
  restart: "no",
} as const;

const Healthcheck = {
  test: ["CMD", "test", "-f", ContainedPaths.ready],
  interval: "1s",
  timeout: "3s",
  retries: 120,
} as const;

/** The managed project (ADR-0018): volume-init and the five contained roles,
 * plus the queue's separate agent plan. Rendered from validated role files;
 * never merged with legacy Compose. Role values are escaped, so Compose
 * interpolates nothing from the operator's shell. */
export class RuntimeComposePlan {
  constructor(private readonly agent = new BrokerComposePlan()) {}

  /** The trusted roles' project. Started by the supervisor, one role at a
   * time, after volume-init. */
  render(lock: RuntimeLock, roles: RuntimeRoleVars, host: RuntimeHost): string {
    if (!RuntimeImage.test(lock.release.runtime))
      throw new Error("Expected immutable runtime image");
    this.requireHost(host);
    const services: Record<string, unknown> = {
      [VolumeInit]: this.volumeInit(lock),
    };
    const secrets: Record<string, unknown> = {};
    for (const role of Object.values(RuntimeRole)) {
      services[role] = this.role(lock, role, roles[role], host);
      for (const name of this.secretNames(role, roles[role]))
        secrets[secretKey(role, name)] = {
          file: join(host.secretsDirectory, role, name),
        };
    }
    return JSON.stringify(
      {
        name: lock.project.name,
        services,
        volumes: Object.fromEntries(
          Object.values(Volume).map((volume) => [volume.name, {}]),
        ),
        secrets,
      },
      null,
      2,
    );
  }

  /** The queue's agent plan: a separate file, since Compose interpolates the
   * per-launch variables in every service. It names the roles' socket
   * volumes as external, so it can never create or replace them. */
  renderAgent(lock: AgentPlanLock): string {
    const sockets = [Volume.PushSocket, Volume.CommandSockets];
    return JSON.stringify(
      {
        name: lock.project.name,
        services: { [Agent]: this.agent.service(lock, AgentSockets) },
        volumes: Object.fromEntries(
          sockets.map((volume) => [
            volume.name,
            { external: true, name: `${lock.project.name}_${volume.name}` },
          ]),
        ),
        networks: this.agent.networks(),
      },
      null,
      2,
    );
  }

  /**
   * One trusted one-shot service on the project's existing volumes, named
   * external so it can never create one. No network, no secret.
   */
  renderOneShot(
    lock: RuntimeLock,
    service: OneShot,
    settings: OneShotSettings,
  ): string {
    if (!RuntimeImage.test(lock.release.runtime))
      throw new Error("Expected immutable runtime image");
    if (
      !Number.isSafeInteger(settings.repositoryId) ||
      settings.repositoryId < 1
    )
      throw new Error("Expected verified repository ID");
    const spec = OneShotSpecs[service](settings);
    return JSON.stringify(
      {
        name: lock.project.name,
        services: {
          [service]: {
            ...Hardened,
            image: lock.release.runtime,
            user: `${RuntimeUser}:${RuntimeUser}`,
            network_mode: "none",
            entrypoint: ["node", join(EntrypointDirectory, spec.entrypoint)],
            environment: Object.fromEntries(
              Object.entries({
                ...spec.environment,
                AIR_PUSH_REPOSITORY_ID: String(settings.repositoryId),
                HOME: ContainedHome,
              }).map(([name, value]) => [name, escape(value)]),
            ),
            volumes: [spec.mount],
          },
        },
        volumes: {
          [spec.volume.name]: {
            external: true,
            name: `${lock.project.name}_${spec.volume.name}`,
          },
        },
      },
      null,
      2,
    );
  }

  private requireHost(host: RuntimeHost): void {
    if (!Number.isSafeInteger(host.repositoryId) || host.repositoryId < 1)
      throw new Error("Expected verified repository ID");
    for (const path of [host.secretsDirectory, host.engineSocket])
      if (!isAbsolute(path) || resolve(path) !== path)
        throw new Error("Expected absolute normalized host path");
    if (
      !Number.isSafeInteger(host.engineSocketGroup) ||
      host.engineSocketGroup < 0
    )
      throw new Error("Expected Docker socket group ID");
  }

  // One-shot and trusted: gives each volume to the runtime user on every
  // start. With only CHOWN, root can chmod a directory it owns, so it takes
  // each volume back first: a volume kept from an earlier run belongs to
  // the runtime user already.
  private volumeInit(lock: RuntimeLock): Readonly<Record<string, unknown>> {
    const targets = Object.values(Volume).map((volume) => volume.path);
    return {
      ...Hardened,
      image: lock.release.runtime,
      user: "0:0",
      cap_add: ["CHOWN"],
      network_mode: "none",
      entrypoint: [
        "sh",
        "-c",
        `chown 0:0 "$$@" && chmod 700 "$$@" && chown ${RuntimeUser}:${RuntimeUser} "$$@"`,
        VolumeInit,
        ...targets,
      ],
      volumes: Object.values(Volume).map((volume) => ({
        type: "volume",
        source: volume.name,
        target: volume.path,
      })),
    };
  }

  private role(
    lock: RuntimeLock,
    role: RuntimeRole,
    vars: Vars,
    host: RuntimeHost,
  ): Readonly<Record<string, unknown>> {
    const secrets = new Set(this.secretNames(role, vars));
    const config = Object.entries(vars).filter(([name]) => !secrets.has(name));
    const environment = Object.fromEntries(
      [
        ...config,
        ...Object.entries(Paths[role]),
        ...this.agentPlan(role, lock),
        ["AIR_MANAGED_REPOSITORY_ID", String(host.repositoryId)],
        ["HOME", ContainedHome],
      ].map(([name, value]) => [name, escape(value)]),
    );
    return {
      ...Hardened,
      image: lock.release.runtime,
      user: `${RuntimeUser}:${RuntimeUser}`,
      entrypoint: [
        "node",
        join(EntrypointDirectory, Entrypoints[role]),
        ContainedFlag,
      ],
      depends_on: {
        [VolumeInit]: { condition: "service_completed_successfully" },
      },
      environment,
      secrets: [...secrets].map((name) => ({
        source: secretKey(role, name),
        target: name,
      })),
      volumes: [...mounts(role), ...this.hostMounts(role, host)],
      healthcheck: Healthcheck,
      ...this.access(role, vars, host),
    };
  }

  // Only the queue starts agents; it renders their plan from these.
  private agentPlan(role: RuntimeRole, lock: RuntimeLock): [string, string][] {
    if (role !== RuntimeRole.Queue) return [];
    return [
      [ContainedAgentPlan.project, lock.project.name],
      [ContainedAgentPlan.origin, lock.project.repository],
      [ContainedAgentPlan.image, lock.release.agent],
    ];
  }

  private access(
    role: RuntimeRole,
    vars: Vars,
    host: RuntimeHost,
  ): Readonly<Record<string, unknown>> {
    if (role === RuntimeRole.Ui) {
      const port = vars.AIR_UI_PORT ?? DefaultUiPort;
      return { ports: [`${LocalAddress}:${port}:${port}`] };
    }
    if (role !== RuntimeRole.Queue) return {};
    // Docker API access is root on the engine; only the queue gets it (§7).
    return { group_add: [String(host.engineSocketGroup)] };
  }

  private hostMounts(role: RuntimeRole, host: RuntimeHost): unknown[] {
    if (role !== RuntimeRole.Queue) return [];
    return [
      {
        type: "bind",
        source: host.engineSocket,
        target: ContainerSocket,
        read_only: true,
        bind: { create_host_path: false },
      },
    ];
  }

  private secretNames(role: RuntimeRole, vars: Vars): string[] {
    return RuntimeSecrets[role].filter((name) => vars[name]?.trim());
  }
}

type OneShotSpec = Readonly<{
  volume: Volume;
  entrypoint: string;
  environment: Vars;
  mount: Readonly<Record<string, unknown>>;
}>;

/** push-review reads only the held subpath; push-approval writes only the
 * approvals volume (ADR-0019 §3). */
const OneShotSpecs: Readonly<
  Record<OneShot, (settings: OneShotSettings) => OneShotSpec>
> = {
  [OneShot.Review]: () => ({
    volume: Volume.PushQuarantine,
    entrypoint: "push-review-cli.js",
    environment: { AIR_PUSH_REVIEW_ROOT: ReviewRoot },
    mount: {
      type: "volume",
      source: Volume.PushQuarantine.name,
      target: join(ReviewRoot, HeldSubpath),
      read_only: ReadOnly,
      volume: { subpath: HeldSubpath },
    },
  }),
  [OneShot.Approval]: (settings) => ({
    volume: Volume.PushApprovals,
    entrypoint: "push-approval-import-cli.js",
    environment: {
      AIR_PUSH_APPROVAL_DIR: Volume.PushApprovals.path,
      AIR_PUSH_APPROVER_PUBLIC_KEY: settings.approverPublicKey,
    },
    mount: {
      type: "volume",
      source: Volume.PushApprovals.name,
      target: Volume.PushApprovals.path,
      read_only: Writable,
    },
  }),
};

/** Each agent sees the push socket and only its own issue's command socket. */
const AgentSockets: readonly AgentSocketMount[] = [
  {
    type: "volume",
    source: Volume.PushSocket.name,
    target: "/run/air-push.sock",
    read_only: true,
    volume: { subpath: "push.sock" },
  },
  {
    type: "volume",
    source: Volume.CommandSockets.name,
    target: "/run/air-command.sock",
    read_only: true,
    volume: { subpath: "issue-${AIR_AGENT_ISSUE:?set issue}/commands.sock" },
  },
];

function mounts(role: RuntimeRole): unknown[] {
  return Mounts[role].map(([volume, readOnly]) => ({
    type: "volume",
    source: volume.name,
    target: volume.path,
    read_only: readOnly,
  }));
}

function secretKey(role: RuntimeRole, name: string): string {
  return `${role}_${name.toLowerCase()}`;
}

/** Compose interpolates `$`; role values are literal. */
function escape(value: string): string {
  return value.replaceAll("$", "$$$$");
}
