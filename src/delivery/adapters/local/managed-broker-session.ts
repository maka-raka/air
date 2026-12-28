import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RuntimeLock } from "../../application/setup-runtime.js";
import {
  BrokerComposePlan,
  type AgentPlanLock,
} from "./broker-compose-plan.js";
import type { BrokerAgentDockerOptions } from "./docker-broker-agent-runtime.js";
import { requireInternalNetwork } from "./docker-egress-network.js";
import { EgressProfile } from "./egress-connect-proxy.js";

type Base = Omit<BrokerAgentDockerOptions, "commandSocket">;
type Host = Pick<
  Base,
  | "repository"
  | "dockerSocket"
  | "egressNetwork"
  | "egressProxy"
  | "path"
  | "home"
>;
type Inspect = (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
type CheckNetwork = (base: Host) => Promise<void>;
type RenderPlan = (lock: AgentPlanLock) => string;
const exec = promisify(execFile);
const LocalTimeoutMs = 15_000;

const inspect: Inspect = async (args, env) =>
  (
    await exec("docker", args, {
      env,
      timeout: LocalTimeoutMs,
      maxBuffer: 64 * 1024,
    })
  ).stdout;

const checkNetwork: CheckNetwork = async (base) => {
  await requireInternalNetwork(
    base,
    { PATH: base.path, HOME: base.home },
    EgressProfile.Agent,
    ["--host", `unix://${base.dockerSocket}`],
  );
};

/** A private Compose snapshot for one trusted queue process, not a credential store. */
export class ManagedBrokerSession {
  constructor(
    private readonly readImage: Inspect = inspect,
    private readonly checkEgress: CheckNetwork = checkNetwork,
    private readonly renderPlan: RenderPlan = (lock) =>
      new BrokerComposePlan().render(lock),
  ) {}

  async open(
    lock: AgentPlanLock,
    base: Base,
  ): Promise<Readonly<{ docker: Base; close(): Promise<void> }>> {
    const plan = await this.checkAgent(lock, base);
    const directory = await mkdtemp(join(tmpdir(), "air-managed-"));
    try {
      const composeFile = join(directory, "compose.json");
      await writeFile(composeFile, plan, { flag: "wx", mode: 0o600 });
      return {
        docker: { ...base, composeFile, managedProject: lock.project.name },
        close: () => rm(directory, { recursive: true, force: true }),
      };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async checkBoth(lock: RuntimeLock, base: Host): Promise<void> {
    await this.checkAgent(lock, base);
    await this.requireLocalImage(lock.release.runtime, base);
  }

  private async checkAgent(lock: AgentPlanLock, base: Host): Promise<string> {
    if (base.repository.toLowerCase() !== lock.project.repository)
      throw new Error(
        "Runtime project origin differs from trusted repository configuration",
      );
    const plan = this.renderPlan(lock);
    await this.checkEgress(base);
    await this.requireLocalImage(lock.release.agent, base);
    return plan;
  }

  private async requireLocalImage(image: string, base: Host): Promise<void> {
    try {
      const raw = await this.readImage(
        [
          "--host",
          `unix://${base.dockerSocket}`,
          "image",
          "inspect",
          "--format",
          "{{json .RepoDigests}}",
          image,
        ],
        { PATH: base.path, HOME: base.home },
      );
      const digests: unknown = JSON.parse(raw);
      if (!Array.isArray(digests) || !digests.includes(image))
        throw new Error("Local image digest mismatch");
    } catch {
      throw new Error(
        "Verified image is not available by digest on the selected Docker daemon; pull it explicitly before managed launch",
      );
    }
  }
}
