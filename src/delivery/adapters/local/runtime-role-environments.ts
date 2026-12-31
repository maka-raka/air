import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { Ed25519RecordSigner } from "../signature/record-signature.js";
import { readEgressSettings } from "./docker-egress-network.js";

const Identity = ["AIR_REPOSITORY", "AIR_MODE"] as const;
const Integrity = ["AIR_LITE_TRUSTED_HEAD", "AIR_OPERATOR_PUBLIC_KEY"] as const;
const Accounts = [
  "AIR_OPERATOR_LOGIN",
  "AIR_AGENT_LOGIN",
  "AIR_AGENT_PUBLIC_KEY",
] as const;
const Approval = ["AIR_APPROVER_LOGINS", "AIR_STATE_ANCHORS"] as const;
/** Host paths of the fork-based runtime. Contained roles get every socket,
 * state and audit path from the project plan's volumes (ADR-0018). */
const HostPaths: ReadonlySet<string> = new Set([
  "AIR_STATE_DIR",
  "AIR_LAUNCH_DIR",
  "AIR_AUDIT_LOG",
  "AIR_LITE_INTEGRITY_FILE",
  "AIR_PUSH_SOCKET_DIR",
  "AIR_PUSH_SOCKET_HOST",
  "AIR_PUSH_INGRESS_DIR",
  "AIR_PUSH_QUARANTINE_DIR",
  "AIR_PUSH_APPROVAL_DIR",
  "AIR_COMMAND_SOCKET_ROOT",
  "AIR_COMMAND_CONTROL_DIR",
]);
export const RuntimeRoleSchema = {
  poller: {
    required: [
      ...Identity,
      ...Integrity,
      ...Accounts,
      ...Approval,
      "AIR_GITHUB_TOKEN",
      "AIR_OPERATOR_SIGNING_KEY",
      "AIR_AGENT_LAUNCH_PHASES",
    ],
    optional: ["AIR_POLL_INTERVAL_MS", "AIR_LEASE_MS", "AIR_RUN_TTL_MS"],
  },
  push: {
    required: [
      ...Identity,
      ...Integrity,
      "AIR_PUSH_REPOSITORY_ID",
      "AIR_PUSH_APPROVER_PUBLIC_KEY",
      "AIR_PUSH_READ_TOKEN",
      "AIR_GITHUB_APP_ID",
      "AIR_GITHUB_APP_INSTALLATION_ID",
      "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
    ],
    optional: [],
  },
  command: {
    required: [
      ...Identity,
      ...Integrity,
      ...Accounts,
      ...Approval,
      "AIR_AGENT_COMMAND_REPOSITORY_ID",
      "AIR_AGENT_TOKEN",
      "AIR_AGENT_SIGNING_KEY",
    ],
    optional: ["AIR_COMMAND_BROKER_MAX", "AIR_RUN_TTL_MS"],
  },
  queue: {
    required: [
      ...Identity,
      "AIR_AGENT_LOGIN",
      "AIR_CHECKOUT_REPOSITORY_ID",
      "AIR_CHECKOUT_APP_ID",
      "AIR_CHECKOUT_APP_INSTALLATION_ID",
      "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
      "AIR_BROKER_DOCKER_SOCKET",
      "AIR_BROKER_EGRESS_NETWORK",
      "AIR_BROKER_EGRESS_PROXY",
    ],
    optional: [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "AIR_AGENT_MAX",
      "AIR_LAUNCH_INTERVAL_MS",
      "AIR_AGENT_MODELS",
    ],
  },
  ui: {
    required: [
      ...Identity,
      ...Accounts,
      "AIR_OPERATOR_PUBLIC_KEY",
      "AIR_UI_TOKEN",
      "AIR_UI_HOST",
    ],
    optional: ["AIR_UI_PORT", "AIR_UI_REFRESH_MS"],
  },
} as const;
type Role = keyof typeof RuntimeRoleSchema;
type Vars = Readonly<Record<string, string>>;
/** The push approver's private key lives on the operator host only, beside
 * the role files and never in one of them (ADR-0019 §2). */
const PushApprover = "push-approver";
export const PushApproverFile = `${PushApprover}.env`;
const ApproverSigningKey = "AIR_PUSH_APPROVER_SIGNING_KEY";
const ApproverPublicKey = "AIR_PUSH_APPROVER_PUBLIC_KEY";
type Environments = Readonly<Record<Role, Vars>>;
const MaxBytes = 64 * 1024;
const Parent = "..";
const Lite = "lite";
const Require = "require";
const Localhost = "127.0.0.1";
const Commit = /^[a-f0-9]{40}$/;
const Id = /^[1-9][0-9]*$/;

function value(env: Vars, name: string): string {
  const raw = env[name];
  if (!raw?.trim()) throw new Error(`Missing required variable ${name}`);
  return raw;
}

function absolute(raw: string): string {
  if (!isAbsolute(raw) || resolve(raw) !== raw)
    throw new Error("Expected absolute normalized service path");
  return raw;
}

function same(
  a: string | undefined,
  b: string | undefined,
  field: string,
): void {
  if (a !== b) throw new Error(`Service configuration mismatch: ${field}`);
}

function distinct(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length)
    throw new Error(`Service values must be separate: ${field}`);
}

function validateRole(role: Role, env: Vars, repository: string): void {
  const allowed: ReadonlySet<string> = new Set([
    ...RuntimeRoleSchema[role].required,
    ...RuntimeRoleSchema[role].optional,
  ]);
  if (Object.keys(env).some((key) => HostPaths.has(key)))
    throw new Error(
      `Remove host paths from ${role} environment; contained roles use the project's volumes`,
    );
  if (Object.keys(env).some((key) => !allowed.has(key)))
    throw new Error(`Unexpected variable in ${role} environment`);
  for (const key of RuntimeRoleSchema[role].required) value(env, key);
  same(value(env, "AIR_REPOSITORY").toLowerCase(), repository, "repository");
  same(value(env, "AIR_MODE"), Lite, "mode");
}

/** Reads role environments without mutating process.env. */
export class RuntimeRoleEnvironments {
  validate(envs: Environments, repository: string) {
    for (const role of Object.keys(RuntimeRoleSchema) as Role[])
      validateRole(role, envs[role], repository);
    const { poller, push, command, queue, ui } = envs;
    for (const field of Integrity) {
      same(poller[field], push[field], field);
      same(poller[field], command[field], field);
    }
    if (!Commit.test(poller.AIR_LITE_TRUSTED_HEAD))
      throw new Error("Invalid trusted baseline SHA");
    for (const field of Accounts) {
      same(poller[field], command[field], field);
      same(poller[field], ui[field], field);
    }
    same(
      poller.AIR_OPERATOR_PUBLIC_KEY,
      ui.AIR_OPERATOR_PUBLIC_KEY,
      "operator public key",
    );
    same(poller.AIR_AGENT_LOGIN, queue.AIR_AGENT_LOGIN, "agent login");
    same(poller.AIR_APPROVER_LOGINS, command.AIR_APPROVER_LOGINS, "approvers");
    same(poller.AIR_STATE_ANCHORS, Require, "poller state anchors");
    same(command.AIR_STATE_ANCHORS, Require, "command state anchors");
    same(ui.AIR_UI_HOST, Localhost, "console bind address");
    const repositoryId = push.AIR_PUSH_REPOSITORY_ID;
    if (!Id.test(repositoryId) || !Number.isSafeInteger(Number(repositoryId)))
      throw new Error("Invalid repository ID");
    same(
      repositoryId,
      command.AIR_AGENT_COMMAND_REPOSITORY_ID,
      "command repository ID",
    );
    same(
      repositoryId,
      queue.AIR_CHECKOUT_REPOSITORY_ID,
      "checkout repository ID",
    );
    distinct(
      [
        poller.AIR_GITHUB_TOKEN,
        push.AIR_PUSH_READ_TOKEN,
        command.AIR_AGENT_TOKEN,
        ui.AIR_UI_TOKEN,
      ],
      "role tokens",
    );
    distinct(
      [poller.AIR_OPERATOR_SIGNING_KEY, command.AIR_AGENT_SIGNING_KEY],
      "signing keys",
    );
    distinct(
      [
        push.AIR_PUSH_APPROVER_PUBLIC_KEY,
        poller.AIR_OPERATOR_PUBLIC_KEY,
        poller.AIR_AGENT_PUBLIC_KEY,
      ],
      "public keys",
    );
    distinct(
      [push.AIR_GITHUB_APP_ID, queue.AIR_CHECKOUT_APP_ID],
      "App identities",
    );
    distinct(
      [
        push.AIR_GITHUB_APP_PRIVATE_KEY_PEM,
        queue.AIR_CHECKOUT_APP_PRIVATE_KEY_PEM,
      ],
      "App keys",
    );
    if (
      !queue.ANTHROPIC_API_KEY?.trim() &&
      !queue.CLAUDE_CODE_OAUTH_TOKEN?.trim()
    )
      throw new Error("Missing queue model credential");
    return {
      repository,
      repositoryId: Number(repositoryId),
      dockerSocket: absolute(queue.AIR_BROKER_DOCKER_SOCKET),
      ...readEgressSettings(
        queue.AIR_BROKER_EGRESS_NETWORK,
        queue.AIR_BROKER_EGRESS_PROXY,
      ),
    };
  }

  async read(directory: string, checkout: string, repository: string) {
    return (await this.snapshot(directory, checkout, repository)).settings;
  }

  /** The same validated bytes are available to exactly one child role. */
  async snapshot(directory: string, checkout: string, repository: string) {
    const root = absolute(directory);
    if ((await realpath(root)) !== root)
      throw new Error("Role directory must be canonical");
    const inside = relative(await realpath(checkout), root);
    const outside = inside === Parent || inside.startsWith(Parent + sep);
    if (!outside)
      throw new Error("Role directory must be outside the target checkout");
    const info = await lstat(root);
    if (!info.isDirectory() || (info.mode & 0o777) !== 0o700)
      throw new Error("Role directory must be private (0700)");
    this.requireOwner(info.uid);
    const envs = {} as Record<Role, Vars>;
    for (const role of Object.keys(RuntimeRoleSchema) as Role[])
      envs[role] = await this.readPrivate(join(root, `${role}.env`), role);
    const settings = this.validate(envs, repository);
    await this.requireApprover(root, envs.push);
    return {
      settings,
      environment: (role: Role) => ({ ...envs[role] }),
    };
  }

  private requireOwner(uid: number): void {
    if (process.getuid?.() !== uid)
      throw new Error("Role files must be owned by the operator");
  }

  /**
   * The approver's private key, for `air push-approve` on this host only
   * (ADR-0019 §2). Call after `snapshot` has checked it against the push role.
   */
  async approverSigningKey(directory: string): Promise<string> {
    const root = absolute(directory);
    const env = await this.readPrivate(
      join(root, PushApproverFile),
      PushApprover,
    );
    return value(env, ApproverSigningKey);
  }

  /** The approver key is checked against the push role, never returned. */
  private async requireApprover(root: string, push: Vars): Promise<void> {
    const env = await this.readPrivate(
      join(root, PushApproverFile),
      PushApprover,
    );
    if (Object.keys(env).join() !== ApproverSigningKey)
      throw new Error(
        `${PushApproverFile} must hold only ${ApproverSigningKey}`,
      );
    let derived: string;
    try {
      derived = Ed25519RecordSigner.fromBase64(
        value(env, ApproverSigningKey),
        ApproverSigningKey,
      ).verifier.exportBase64();
    } catch {
      throw new Error(`Invalid ${ApproverSigningKey}`);
    }
    same(derived, push[ApproverPublicKey], "push approver key");
  }

  private async readPrivate(path: string, role: string): Promise<Vars> {
    try {
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await handle.stat();
        if (!info.isFile() || (info.mode & 0o777) !== 0o600)
          throw new Error("Unsafe role file");
        this.requireOwner(info.uid);
        if (info.size > MaxBytes || info.nlink !== 1)
          throw new Error("Invalid role file");
        const bytes = Buffer.alloc(MaxBytes + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== info.size || bytesRead > MaxBytes)
          throw new Error("Role file changed");
        const parsed = parseEnv(bytes.subarray(0, bytesRead).toString("utf8"));
        return Object.fromEntries(
          Object.entries(parsed).map(([key, val]) => [key, val ?? ""]),
        );
      } finally {
        await handle.close();
      }
    } catch {
      throw new Error(
        `Cannot read private ${role}.env; expected an owned regular 0600 file`,
      );
    }
  }
}
