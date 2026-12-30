import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import type { RuntimeRoleScaffoldPort } from "../../application/prepare-runtime-roles.js";
import { generateRecordKeys } from "../signature/record-signature.js";
import {
  PushApproverFile,
  RuntimeRoleSchema,
} from "./runtime-role-environments.js";

const DirectoryMode = 0o700;
const FileMode = 0o600;
const WriteByOthers = 0o022;
const Parent = "..";
const Existing = "EEXIST";
const Missing = "ENOENT";
const Repository = /^[a-z0-9-]+\/[a-z0-9][a-z0-9_.-]*$/;
type Role = keyof typeof RuntimeRoleSchema;
const Roles = Object.keys(RuntimeRoleSchema) as Role[];
const Queue: Role = "queue";
const ModelKeys = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
type KeyPair = Readonly<{ privateKey: string; publicKey: string }>;

function contains(directory: string, path: string): boolean {
  const offset = relative(directory, path);
  return offset !== Parent && !offset.startsWith(Parent + sep);
}

/** Fresh private scaffold only. Existing trees, including partially prepared
 * roots, are never read, modified or deleted. */
export class RuntimeRoleScaffold implements RuntimeRoleScaffoldPort {
  constructor(
    private readonly checkout: string,
    private readonly approverKeys: () => KeyPair = generateRecordKeys,
  ) {}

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
    // The one credential AIR generates: the push approver pair (ADR-0019).
    const approver = this.approverKeys();
    const files = [
      ...Roles.map((role) => ({
        name: role + ".env",
        content: this.render(role, repository, approver.publicKey),
      })),
      { name: PushApproverFile, content: this.renderApprover(approver) },
    ];
    try {
      await mkdir(directory, { mode: DirectoryMode });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Existing)
        throw new Error("Role directory already exists; no files changed");
      throw new Error("Cannot create private role directory");
    }
    try {
      await this.requirePrivateDirectory(directory);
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

  // Contained roles get every socket, state and audit path from the
  // project's volumes (ADR-0018); the role files hold no host paths.
  private defaults(
    repository: string,
    approverPublicKey: string,
  ): Readonly<Record<string, string>> {
    return {
      AIR_REPOSITORY: repository,
      AIR_MODE: "lite",
      AIR_STATE_ANCHORS: "require",
      AIR_UI_HOST: "127.0.0.1",
      AIR_PUSH_APPROVER_PUBLIC_KEY: approverPublicKey,
    };
  }

  private renderApprover(keys: KeyPair): string {
    const key = "AIR_PUSH_APPROVER_SIGNING_KEY";
    const content = [
      "# AIR push approver: operator host only. Signs push approvals.",
      "# Never copy it into a role file, container, CI or the repository.",
      key + "='" + keys.privateKey + "'",
      "",
    ].join("\n");
    if (parseEnv(content)[key] !== keys.privateKey)
      throw new Error("Approver key cannot be represented safely in dotenv");
    return content;
  }

  private render(
    role: Role,
    repository: string,
    approverPublicKey: string,
  ): string {
    const defaults = this.defaults(repository, approverPublicKey);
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
    // No origin may inject an extra dotenv assignment or truncate a value.
    const parsed = parseEnv(content);
    if (Object.keys(parsed).length !== keys.length)
      throw new Error("Role values cannot be represented safely in dotenv");
    if (keys.some((key) => parsed[key] !== values[key]))
      throw new Error("Role values cannot be represented safely in dotenv");
    return content;
  }
}
