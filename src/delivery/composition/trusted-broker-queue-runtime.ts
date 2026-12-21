import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  CommandBrokerControlClient,
  requireSeparateControlRoot,
} from "../adapters/local/command-broker-control.js";
import {
  AgentModelPolicy,
  DispatchAgentLaunches,
  type AgentLaunch,
  type AgentRuntimePort,
} from "../application/agent-launch.js";
import { PublishAgentRuns } from "../application/agent-runs.js";
import { RecoverDeadRuns } from "../application/recover-dead-runs.js";
import { FileAgentLaunchQueue } from "../adapters/local/file-agent-launch-queue.js";
import { FileLaunchQueueOwnership } from "../adapters/local/file-launch-queue-ownership.js";
import {
  FileAgentRunsSnapshot,
  agentRunsFile,
} from "../adapters/local/file-agent-runs-snapshot.js";
import {
  TrustedCheckoutCredentialRuntime,
  type TrustedCheckoutCredentialConfig,
} from "./trusted-checkout-credential-runtime.js";
import type { LauncherRound } from "./launcher.js";
import type { AgentRunsSourcePort } from "../application/agent-runs.js";
import type {
  ExitedRun,
  ExitedRunsPort,
  RunFinisherPort,
} from "../application/recover-dead-runs.js";
import {
  DockerBrokerAgentRuntime,
  brokerAgentInventory,
  type BrokerAgentDockerOptions,
} from "../adapters/local/docker-broker-agent-runtime.js";
import type { CheckoutCredential } from "../adapters/github/github-app-installation-token-issuer.js";

type Inventory = Pick<AgentRuntimePort, "running"> &
  AgentRunsSourcePort &
  ExitedRunsPort &
  Readonly<{ retainedIssues(): Promise<readonly number[]> }>;

type Runtime = Pick<
  DockerBrokerAgentRuntime,
  "verifyTransport" | "startRun" | "finishRun"
>;

type Provisioner = Readonly<{
  ensure(issue: number, attempt: string): Promise<void>;
  confirm(issue: number, attempt: string): Promise<void>;
  beginReconciliation(snapshot: string): Promise<void>;
  reconcile(snapshot: string, retained: readonly number[]): Promise<void>;
}>;

type Issuer = Readonly<{ issue(): Promise<CheckoutCredential | null> }>;

type RunAccess = Readonly<{
  runtime: Runtime;
  credential: CheckoutCredential;
}>;

/** Trusted runtime implementing the existing queue and recovery ports.
 * No legacy adapter, raw write credential, or caller-selected socket path.
 * The composed dispatcher coordinates access to its local queue. */
export class TrustedBrokerQueueRuntime
  implements
    AgentRuntimePort,
    AgentRunsSourcePort,
    ExitedRunsPort,
    RunFinisherPort
{
  constructor(
    private readonly inventory: Inventory,
    private readonly runtimeForIssue: (issue: number) => Runtime,
    private readonly issuer: Issuer,
    private readonly maxRunning: number,
    private readonly provisioner: Provisioner,
    private readonly newAttempt: () => string = randomUUID,
  ) {
    if (!Number.isSafeInteger(maxRunning) || maxRunning <= 0)
      throw new Error("Invalid broker-only capacity");
  }

  running(): Promise<readonly number[]> {
    return this.inventory.running();
  }

  runs() {
    return this.inventory.runs();
  }

  exited() {
    return this.inventory.exited();
  }

  finishers() {
    return this.inventory.finishers();
  }

  async start(launch: AgentLaunch, model: string | null): Promise<void> {
    const attempt = this.newAttempt();
    try {
      const access = await this.access(launch.issue, attempt);
      await access.runtime.startRun(launch, access.credential, model);
      await this.confirmLaunch(launch.issue, attempt);
    } catch {
      throw new Error("Broker-only launch refused");
    }
  }

  async finish(run: ExitedRun): Promise<void> {
    const attempt = this.newAttempt();
    try {
      if (!(await this.recoverable(run))) throw new Error("Not recoverable");
      const access = await this.access(run.issue, attempt);
      await access.runtime.finishRun(run, access.credential);
      await this.confirmLaunch(run.issue, attempt);
    } catch {
      throw new Error("Broker-only recovery refused");
    }
  }

  /** Called before recovery and dispatch under the same queue round lock. */
  async reconcile(): Promise<void> {
    const snapshot = this.newAttempt();
    await this.provisioner.beginReconciliation(snapshot);
    await this.provisioner.reconcile(
      snapshot,
      await this.inventory.retainedIssues(),
    );
  }

  private async confirmLaunch(issue: number, attempt: string): Promise<void> {
    try {
      await this.provisioner.confirm(issue, attempt);
    } catch {
      // A successful launch must not be reported as failed because the
      // retirement acknowledgement was lost. The service retains uncertainty.
      console.error("AIR broker retirement confirmation unavailable");
    }
  }

  private async recoverable(run: ExitedRun): Promise<boolean> {
    if (run.finishes !== undefined) return false;
    if (run.exitCode === null || run.exitCode === 0) return false;
    const [exited, finishers] = await Promise.all([
      this.inventory.exited(),
      this.inventory.finishers(),
    ]);
    if (finishers.includes(run.name)) return false;
    return exited.some(
      (entry) =>
        entry.name === run.name &&
        entry.issue === run.issue &&
        entry.exitCode === run.exitCode &&
        entry.finishes === undefined,
    );
  }

  private async access(issue: number, attempt: string): Promise<RunAccess> {
    if (!Number.isSafeInteger(issue) || issue <= 0)
      throw new Error("Invalid issue");
    const running = await this.inventory.running();
    if (running.includes(issue)) throw new Error("Issue already running");
    if (running.length >= this.maxRunning) throw new Error("At capacity");
    await this.provisioner.ensure(issue, attempt);
    const runtime = this.runtimeForIssue(issue);
    await runtime.verifyTransport(issue);
    const credential = await this.issuer.issue();
    if (!credential) throw new Error("No verified checkout credential");
    return { runtime, credential };
  }
}

export type TrustedBrokerQueueConfig = Readonly<{
  docker: Omit<BrokerAgentDockerOptions, "commandSocket">;
  checkout: TrustedCheckoutCredentialConfig;
  commandSocketRoot: string;
  commandControlDir: string;
  launchDir: string;
  maxRunning: number;
  models: ReadonlyMap<string, string>;
}>;

/** Opt-in composition: requires a separate trusted lifecycle service and
 * a dedicated queue. No legacy credentials or service are selected. */
export function composeTrustedBrokerQueue(
  config: TrustedBrokerQueueConfig,
): LauncherRound {
  if (config.checkout.repositoryId !== config.docker.repositoryId)
    throw new Error("Checkout repository mismatch");
  requireSeparateControlRoot(
    config.commandSocketRoot,
    config.commandControlDir,
  );
  const launchDir = resolve(config.launchDir);
  const runtime = new TrustedBrokerQueueRuntime(
    brokerAgentInventory(config.docker),
    (issue) =>
      new DockerBrokerAgentRuntime({
        ...config.docker,
        commandSocket: join(
          config.commandSocketRoot,
          `issue-${issue}`,
          "commands.sock",
        ),
      }),
    new TrustedCheckoutCredentialRuntime(config.checkout),
    config.maxRunning,
    new CommandBrokerControlClient(
      config.commandControlDir,
      config.docker.repositoryId,
    ),
  );
  const dispatcher = new DispatchAgentLaunches(
    new FileAgentLaunchQueue(launchDir),
    runtime,
    config.maxRunning,
    new AgentModelPolicy(config.models),
  );
  const recovery = new RecoverDeadRuns(runtime, runtime);
  const publisher = new PublishAgentRuns(
    runtime,
    new FileAgentRunsSnapshot(agentRunsFile(launchDir)),
  );
  const ownership = new FileLaunchQueueOwnership(
    launchDir,
    `broker-only:${config.docker.repositoryId}`,
  );
  return {
    roundOnce: () =>
      ownership.run(async () => {
        await runtime.reconcile();
        const recovered = await recovery.recoverOnce();
        const dispatched = await dispatcher.dispatchOnce();
        await publisher.publishOnce();
        return { dispatched, recovered };
      }),
  };
}
