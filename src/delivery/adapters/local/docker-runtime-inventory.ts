import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { isAbsolute, resolve } from "node:path";
import type { RuntimeInventoryPort } from "../../application/run-managed-runtime.js";
import { AgentContainerLabel } from "./docker-agent-runtime.js";

const run = promisify(execFile);
const TimeoutMs = 15_000;
const PollMs = 2_000;
const DrainTimeoutMs = 10 * 60_000;
const Id = /^[a-f0-9]{64}$/;
const State = {
  Created: "created",
  Running: "running",
  Paused: "paused",
  Restarting: "restarting",
  Removing: "removing",
  Exited: "exited",
  Dead: "dead",
} as const;
type State = (typeof State)[keyof typeof State];
const States: ReadonlySet<string> = new Set(Object.values(State));
const Format = [
  "{{.ID}}",
  `{{.Label "${AgentContainerLabel.BrokerRepository}"}}`,
  "{{.State}}",
].join("\t");

type Settings = Readonly<{
  repositoryId: number;
  dockerSocket: string;
  path: string;
  home: string;
}>;
type Inspect = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;
const inspect: Inspect = async (args, env) =>
  (
    await run("docker", [...args], {
      env,
      timeout: TimeoutMs,
      maxBuffer: 1024 * 1024,
    })
  ).stdout;

/** No lossy projection or running-only filter. Only exited containers are
 * quiescent; dead/created/restarting/paused/removing refuse shutdown. */
export class DockerRuntimeInventory implements RuntimeInventoryPort {
  constructor(
    private readonly settings: Settings,
    private readonly read: Inspect = inspect,
    private readonly wait: (ms: number) => Promise<unknown> = sleep,
    private readonly now: () => number = () => performance.now(),
    private readonly drainTimeoutMs = DrainTimeoutMs,
  ) {
    if (
      !Number.isSafeInteger(settings.repositoryId) ||
      settings.repositoryId <= 0
    )
      throw new Error("Invalid inventory repository ID");
    if (
      !isAbsolute(settings.dockerSocket) ||
      resolve(settings.dockerSocket) !== settings.dockerSocket
    )
      throw new Error("Expected explicit local Docker socket");
  }

  async requireEmpty(): Promise<void> {
    if ((await this.states()).length !== 0)
      throw new Error(
        "Retained runtime containers require operator reconciliation",
      );
  }

  async waitForDrain(): Promise<void> {
    const deadline = this.now() + this.drainTimeoutMs;
    for (;;) {
      const states = await this.states();
      if (states.every((state) => state === State.Exited)) return;
      const remaining = deadline - this.now();
      if (remaining <= 0) throw new Error("Runtime drain timeout");
      await this.wait(Math.min(PollMs, remaining));
    }
  }

  private async states(): Promise<readonly State[]> {
    const scope = String(this.settings.repositoryId);
    const raw = await this.read(
      [
        "--host",
        `unix://${this.settings.dockerSocket}`,
        "ps",
        "--all",
        "--no-trunc",
        "--filter",
        `label=${AgentContainerLabel.BrokerRepository}=${scope}`,
        "--format",
        Format,
      ],
      { PATH: this.settings.path, HOME: this.settings.home },
    ).catch(() => {
      throw new Error("Runtime inventory unavailable");
    });
    if (raw === "") return [];
    const rows = raw.endsWith("\n")
      ? raw.slice(0, -1).split("\n")
      : raw.split("\n");
    const ids = new Set<string>();
    return rows.map((row) => {
      const fields = row.split("\t");
      const [id, repository, state] = fields;
      if (fields.length !== 3 || repository !== scope)
        throw new Error("Invalid runtime inventory scope");
      if (!Id.test(id) || ids.has(id))
        throw new Error("Invalid runtime container identity");
      if (!States.has(state))
        throw new Error("Unknown runtime container state");
      ids.add(id);
      return state as State;
    });
  }
}
