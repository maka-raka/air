import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const Missing = "ENOENT";
const Parent = "..";

export class RuntimePilotPaths {
  constructor(private readonly checkout: string) {}

  async verify(
    directories: readonly string[],
    empty: readonly string[],
    files: readonly string[],
  ): Promise<void> {
    if (new Set(files).size !== files.length)
      throw new Error("Trusted state files must be distinct");
    for (const file of files) {
      if (
        empty.some(
          (root) =>
            relative(root, file) !== Parent &&
            !relative(root, file).startsWith(Parent + sep),
        )
      )
        throw new Error("Trusted state file overlaps broker root");
    }
    for (const directory of new Set([
      ...directories,
      ...empty,
      ...files.map(dirname),
    ]))
      await this.directory(directory);
    for (const directory of empty) {
      if ((await readdir(directory)).length !== 0)
        throw new Error("Broker root contains retained state");
    }
    for (const file of files) await this.file(file);
  }

  private outside(path: string): void {
    if (!isAbsolute(path) || resolve(path) !== path)
      throw new Error("Expected absolute pilot path");
    const from = relative(this.checkout, path);
    if (from !== Parent && !from.startsWith(Parent + sep))
      throw new Error("Trusted state must be outside target checkout");
    const back = relative(path, this.checkout);
    if (back !== Parent && !back.startsWith(Parent + sep))
      throw new Error("Trusted state must not contain target checkout");
  }

  private async directory(path: string): Promise<void> {
    this.outside(path);
    if ((await realpath(path)) !== path)
      throw new Error("Trusted directory must be canonical");
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.())
      throw new Error("Trusted directory must be owned");
    if ((info.mode & 0o777) !== 0o700)
      throw new Error("Trusted directory must be private");
  }

  private async file(path: string): Promise<void> {
    this.outside(path);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.uid !== process.getuid?.())
        throw new Error("Trusted state file must be owned and regular");
      if ((info.mode & 0o077) !== 0 || info.nlink !== 1)
        throw new Error("Trusted state file must be private");
      if ((await realpath(path)) !== path)
        throw new Error("Trusted state file must be canonical");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== Missing) throw error;
    }
  }
}
