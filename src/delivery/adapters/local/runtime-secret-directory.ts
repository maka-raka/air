import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const VariableName = /^[A-Z][A-Z0-9_]{0,127}$/;
const MaxSecretBytes = 65_536;
const Missing = "ENOENT";

/** A contained role's credentials: one regular file per variable, named by
 * the variable (ADR-0018 §6). An absent directory holds no secrets. */
export class RuntimeSecretDirectory {
  constructor(private readonly directory: string) {}

  async read(): Promise<Readonly<Record<string, string>>> {
    const values: Record<string, string> = {};
    for (const name of await this.names())
      values[name] = await this.value(name);
    return values;
  }

  private async names(): Promise<string[]> {
    try {
      return (await readdir(this.directory)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === Missing) return [];
      throw new Error("Secret directory is unreadable");
    }
  }

  private async value(name: string): Promise<string> {
    if (!VariableName.test(name))
      throw new Error("Secret file is not named as a variable");
    const path = join(this.directory, name);
    const info = await lstat(path);
    if (!info.isFile()) throw new Error("Secret must be a regular file");
    if (info.size > MaxSecretBytes) throw new Error("Secret file is too large");
    return readFile(path, "utf8");
  }
}
