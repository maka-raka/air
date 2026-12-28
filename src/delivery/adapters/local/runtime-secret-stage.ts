import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { RuntimeRole } from "../../application/supervise-runtime.js";
import {
  RuntimeSecrets,
  type RuntimeRoleVars,
} from "./runtime-compose-plan.js";

const PrivateDirectory = 0o700;
// Outside Swarm a Compose secret is a bind mount that keeps the host owner;
// the runtime user reads it through the other bits. The private directory
// is the boundary (ADR-0018 §6).
const MountedSecret = 0o644;
const CreateOnly = "wx";
const Prefix = "air-secrets-";
const Missing = "ENOENT";

export type StagedSecrets = Readonly<{
  directory: string;
  remove(): Promise<void>;
}>;

/** Writes each role's credentials as <role>/<VARIABLE> files for the roles
 * plan, in a fresh private directory, and removes them on request. */
export class RuntimeSecretStage {
  constructor(private readonly parent: string) {
    if (!isAbsolute(parent) || resolve(parent) !== parent)
      throw new Error("Expected absolute normalized secret parent");
  }

  async stage(roles: RuntimeRoleVars): Promise<StagedSecrets> {
    const directory = await realpath(await mkdtemp(join(this.parent, Prefix)));
    const remove = () => rm(directory, { recursive: true, force: true });
    try {
      await chmod(directory, PrivateDirectory);
      for (const role of Object.values(RuntimeRole))
        await this.write(directory, role, roles[role]);
    } catch {
      await remove();
      throw new Error("Managed secrets could not be staged");
    }
    return { directory, remove };
  }

  /** Read-only preflight: the parent, if it exists, is private and holds
   * no staged secrets left by a run that did not stop cleanly. */
  async requireNoneStaged(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Missing) return;
      throw new Error("Managed secret staging unavailable");
    }
    const info = await lstat(this.parent);
    if ((await realpath(this.parent)) !== this.parent)
      throw new Error("Managed secret staging must be canonical");
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Managed secret staging must be owned");
    if ((info.mode & 0o777) !== PrivateDirectory)
      throw new Error("Managed secret staging must be private");
    if (entries.some((name) => name.startsWith(Prefix)))
      throw new Error("Staged secrets remain from an earlier run");
  }

  private async write(
    directory: string,
    role: RuntimeRole,
    vars: Readonly<Record<string, string>>,
  ): Promise<void> {
    const names = RuntimeSecrets[role].filter((name) => vars[name]?.trim());
    const roleDirectory = join(directory, role);
    await mkdir(roleDirectory, { mode: PrivateDirectory });
    for (const name of names) {
      const file = join(roleDirectory, name);
      await writeFile(file, vars[name], {
        flag: CreateOnly,
        mode: MountedSecret,
      });
      await chmod(file, MountedSecret);
    }
  }
}
