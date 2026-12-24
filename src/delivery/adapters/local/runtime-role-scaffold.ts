import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import type { RuntimeRoleScaffoldPort } from "../../application/prepare-runtime-roles.js";
import { RuntimeRoleSchema } from "./runtime-role-environments.js";

const DirectoryMode = 0o700;
const FileMode = 0o600;
const WriteByOthers = 0o022;
const Parent = "..";
const Existing = "EEXIST";
const Missing = "ENOENT";
const Repository = /^[a-z0-9-]+\/[a-z0-9][a-z0-9_.-]*$/;
const Layout = {
  State: "state",
  Launch: "launch",
  Integrity: "integrity",
  Push: "push-socket",
  Ingress: "ingress",
  Quarantine: "quarantine",
  Approval: "approval",
  Command: "command-sockets",
  Control: "command-control",
} as const;
type Role = keyof typeof RuntimeRoleSchema;
const Roles = Object.keys(RuntimeRoleSchema) as Role[];
const Queue: Role = "queue";
const Command: Role = "command";
const ModelKeys = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;

function contains(directory: string, path: string): boolean {
  const offset = relative(directory, path);
  return offset !== Parent && !offset.startsWith(Parent + sep);
}

/** Fresh private scaffold only. Existing trees, including partially prepared
 * roots, are never read, modified or deleted. */
export class RuntimeRoleScaffold implements RuntimeRoleScaffoldPort {
  constructor(private readonly checkout: string) {}

  async checkFresh(directory: string): Promise<void> {
    await this.requireTarget(directory);
    try {
      await lstat(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Missing) return;
      throw new Error("Cannot inspect role directory");
    }
    throw new Error("Role directory already exists; no files changed");
  }

  async create(directory: string, repository: string): Promise<void> {
    await this.checkFresh(directory);
    if (!Repository.test(repository))
      throw new Error("Invalid repository hint");
    const files = Roles.map((role) => ({
      name: role + ".env",
      content: this.render(role, directory, repository),
    }));
    try {
      await mkdir(directory, { mode: DirectoryMode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Existing)
        throw new Error("Role directory already exists; no files changed");
      throw new Error("Cannot create private role directory");
    }
    try {
      await this.requirePrivateDirectory(directory);
      for (const name of Object.values(Layout)) {
        const path = join(directory, name);
        await mkdir(path, { mode: DirectoryMode });
        await this.requirePrivateDirectory(path);
      }
      for (const file of files) {
        const path = join(directory, file.name);
        await writeFile(path, file.content, { flag: "wx", mode: FileMode });
        const info = await lstat(path);
        if (!info.isFile() || info.uid !== process.getuid?.())
          throw new Error("Invalid role file");
        if ((info.mode & 0o777) !== FileMode)
          throw new Error("Invalid role file mode");
      }
    } catch {
      throw new Error(
        "Private scaffold incomplete; retained for manual inspection. No existing files overwritten.",
      );
    }
  }

  private async requireTarget(directory: string): Promise<void> {
    if (!isAbsolute(directory) || resolve(directory) !== directory)
      throw new Error("Expected an absolute normalized new role directory");
    const checkout = await realpath(this.checkout);
    if (contains(checkout, directory) || contains(directory, checkout))
      throw new Error(
        "Role directory must be separate from the target checkout",
      );
    const parent = dirname(directory);
    if ((await realpath(parent)) !== parent)
      throw new Error("Role directory parent must be canonical");
    const info = await lstat(parent);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Role directory parent must be owned");
    if ((info.mode & WriteByOthers) !== 0)
      throw new Error("Role directory parent must not be writable by others");
  }

  private async requirePrivateDirectory(path: string): Promise<void> {
    if ((await realpath(path)) !== path)
      throw new Error("Role directory must be canonical");
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Role directory must be owned");
    if ((info.mode & 0o777) !== DirectoryMode)
      throw new Error("Role directory must be private");
  }

  private defaults(
    directory: string,
    repository: string,
    role: Role,
  ): Readonly<Record<string, string>> {
    return {
      AIR_REPOSITORY: repository,
      AIR_MODE: "lite",
      AIR_STATE_ANCHORS: "require",
      AIR_UI_HOST: "127.0.0.1",
      AIR_LITE_INTEGRITY_FILE: join(
        directory,
        Layout.Integrity,
        "checkpoint.json",
      ),
      AIR_STATE_DIR: join(directory, Layout.State),
      AIR_LAUNCH_DIR: join(directory, Layout.Launch),
      AIR_AUDIT_LOG: join(
        directory,
        Layout.State,
        role === Command ? "command.jsonl" : "poller.jsonl",
      ),
      AIR_PUSH_SOCKET_DIR: join(directory, Layout.Push),
      AIR_PUSH_SOCKET_HOST: join(directory, Layout.Push, "push.sock"),
      AIR_PUSH_INGRESS_DIR: join(directory, Layout.Ingress),
      AIR_PUSH_QUARANTINE_DIR: join(directory, Layout.Quarantine),
      AIR_PUSH_APPROVAL_DIR: join(directory, Layout.Approval),
      AIR_COMMAND_SOCKET_ROOT: join(directory, Layout.Command),
      AIR_COMMAND_CONTROL_DIR: join(directory, Layout.Control),
    };
  }

  private render(role: Role, directory: string, repository: string): string {
    const defaults = this.defaults(directory, repository, role);
    const keys = [
      ...RuntimeRoleSchema[role].required,
      ...(role === Queue ? ModelKeys : []),
    ];
    const values = Object.fromEntries(
      keys.map((key) => [key, defaults[key] ?? ""]),
    );
    const lines = Object.entries(values).map(([key, value]) =>
      value ? key + "='" + value + "'" : key + "=",
    );
    const content = [
      "# AIR managed private pilot: " + role,
      "# Fill empty required values manually; do not source or commit this file.",
      ...(role === Queue
        ? [
            "# Supply exactly one scoped model credential; leave the other empty.",
          ]
        : []),
      ...lines,
      "",
    ].join("\n");
    // No path or origin may inject an extra dotenv assignment or truncate a value.
    const parsed = parseEnv(content);
    if (Object.keys(parsed).length !== keys.length)
      throw new Error("Role directory cannot be represented safely in dotenv");
    if (keys.some((key) => parsed[key] !== values[key]))
      throw new Error("Role directory cannot be represented safely in dotenv");
    return content;
  }
}
