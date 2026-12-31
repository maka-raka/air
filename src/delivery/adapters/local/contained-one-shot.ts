import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { runBytesInOwnGroup } from "./own-group-command.js";
import type { OneShot } from "./runtime-compose-plan.js";

const CommandTimeoutMs = 120_000;
const MaxOutputBytes = 33 * 1024 * 1024;
const ProjectName = /^air-[0-9a-f]{24}$/;
const PlanFile = "compose.json";
const PrivateFile = 0o600;
const CreateOnly = "wx";

type Settings = Readonly<{
  project: string;
  /** The host client's daemon socket. */
  dockerSocket: string;
  path: string;
  home: string;
}>;

/** Runs one Docker CLI command with optional input; resolves with stdout. */
export type DockerBytesCommand = (
  args: readonly string[],
  input?: Buffer,
) => Promise<Buffer>;

function hostDocker(settings: Settings): DockerBytesCommand {
  return (args, input) =>
    runBytesInOwnGroup(
      "docker",
      ["--host", `unix://${settings.dockerSocket}`, ...args],
      {
        env: { PATH: settings.path, HOME: settings.home },
        timeoutMs: CommandTimeoutMs,
        maxBytes: MaxOutputBytes,
        input,
      },
    );
}

/**
 * Runs a trusted one-shot service of the project (ADR-0019 §3) from its own
 * private plan, removed afterwards. The plan names the project's volumes as
 * external, so a project that never started fails instead of creating one.
 */
export class ContainedOneShot {
  constructor(
    private readonly settings: Settings,
    private readonly docker: DockerBytesCommand = hostDocker(settings),
  ) {
    if (!ProjectName.test(settings.project))
      throw new Error("Invalid runtime project name");
    if (!isAbsolute(settings.dockerSocket))
      throw new Error("Expected absolute Docker socket");
    if (resolve(settings.dockerSocket) !== settings.dockerSocket)
      throw new Error("Expected normalized Docker socket");
  }

  async run(
    plan: string,
    service: OneShot,
    args: readonly string[],
    input?: Buffer,
  ): Promise<Buffer> {
    const directory = await mkdtemp(join(tmpdir(), "air-one-shot-"));
    try {
      const file = join(directory, PlanFile);
      await writeFile(file, plan, { flag: CreateOnly, mode: PrivateFile });
      return await this.docker(
        [
          "compose",
          "--env-file",
          "/dev/null",
          "--project-name",
          this.settings.project,
          "--file",
          file,
          "run",
          "--rm",
          "--no-deps",
          "-T",
          service,
          ...args,
        ],
        input,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
