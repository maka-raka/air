import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const TimeoutMs = 60_000;
const RuntimeImage = /^ghcr\.io\/maka-raka\/air@sha256:[0-9a-f]{64}$/;
const Target = "/run/docker.sock";
const SocketType = "socket";
const Answer = /^(0|[1-9][0-9]{0,9}) (.+)$/;

type Settings = Readonly<{
  /** The host client's daemon socket. */
  dockerSocket: string;
  /** The engine's socket as the engine sees it, mounted into the queue. */
  engineSocket: string;
  /** Verified runtime image, already present locally. */
  image: string;
  path: string;
  home: string;
}>;
type Run = (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>;
const execute: Run = async (args, env) =>
  (await run("docker", [...args], { env, timeout: TimeoutMs })).stdout;

/** Which group may use the engine socket inside the queue container
 * (ADR-0018 §7). On Docker Desktop the in-VM socket is root:root 0660; on
 * Linux it is usually root:docker. Asked from a throwaway container, so the
 * answer is what the queue will see, not what the host shows. */
export class DockerEngineSocketProbe {
  constructor(
    private readonly settings: Settings,
    private readonly runner: Run = execute,
  ) {
    for (const path of [settings.dockerSocket, settings.engineSocket])
      if (!isAbsolute(path) || resolve(path) !== path)
        throw new Error("Expected absolute normalized Docker socket path");
    if (!RuntimeImage.test(settings.image))
      throw new Error("Expected immutable runtime image");
  }

  async group(): Promise<number> {
    const { dockerSocket, engineSocket, image, path, home } = this.settings;
    let output: string;
    try {
      output = await this.runner(
        [
          "--host",
          `unix://${dockerSocket}`,
          "run",
          "--rm",
          "--pull",
          "never",
          "--network",
          "none",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges:true",
          "--mount",
          `type=bind,source=${engineSocket},target=${Target},readonly`,
          "--entrypoint",
          "stat",
          image,
          "-c",
          "%g %F",
          Target,
        ],
        { PATH: path, HOME: home },
      );
    } catch {
      throw new Error("Docker engine socket is unavailable to containers");
    }
    return this.parse(output.trim());
  }

  private parse(answer: string): number {
    const match = Answer.exec(answer);
    if (!match || match[2] !== SocketType)
      throw new Error("Docker engine socket is not a socket in containers");
    return Number(match[1]);
  }
}
