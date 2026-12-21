import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AgentLaunch,
  AgentRuntimePort,
} from "../../application/agent-launch.js";
import type {
  AgentRun,
  AgentRunsSourcePort,
} from "../../application/agent-runs.js";
import type {
  ExitedRun,
  ExitedRunsPort,
  RunFinisherPort,
} from "../../application/recover-dead-runs.js";
import { DeliveryPhase } from "../../domain/state-machine.js";
import type { Phase } from "../../domain/state-machine.js";

/** Runs a program without a shell and returns its stdout. */
export type CommandRunner = (
  file: string,
  args: readonly string[],
) => Promise<string>;

const run = promisify(execFile);
const MAX_OUTPUT_BYTES = 1024 * 1024;

export const execFileRunner: CommandRunner = async (file, args) =>
  (await run(file, [...args], { maxBuffer: MAX_OUTPUT_BYTES })).stdout;

export type DockerAgentRuntimeOptions = Readonly<{
  /** The Docker CLI, e.g. `docker` or `podman`. */
  docker: string;
  /** compose.yaml that defines the agent service and its env files. */
  composeFile: string;
  /** Name of the agent service in that file. */
  service: string;
}>;

/** Container labels the runtime sets and counts by. */
export const AgentContainerLabel = {
  Issue: "air.agent.issue",
  Phase: "air.agent.phase",
  /** Only broker-only runs have this immutable repository scope. */
  BrokerRepository: "air.agent.broker-repository",
  /** On a finisher: the run it closes (ADR-0011 §7). */
  Finishes: "air.agent.finishes",
} as const;

/** Container states of a run that is over. */
const ContainerState = { Exited: "exited", Dead: "dead" } as const;
const FINISH_FLAG = "--finish";
const FINISH_PHASE = "finish";
/** `docker ps` status of a stopped container: "Exited (137) 2 minutes ago". */
const EXIT_STATUS = /^Exited \((\d{1,3})\)/;
/** What Docker allows in a container name. */
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const EXITED_FORMAT = [
  "{{.Names}}",
  `{{.Label "${AgentContainerLabel.Issue}"}}`,
  "{{.Status}}",
  `{{.Label "${AgentContainerLabel.Finishes}"}}`,
  `{{.Label "${AgentContainerLabel.BrokerRepository}"}}`,
].join("\t");

const NAME_PREFIX = "air-agent";
/** Checked again here: the name ends up in a process argument. */
const MODEL_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const FIELD_SEPARATOR = "\t";
/** Docker's `.State` for a container that is up. */
const RUNNING_STATE = "running";
const PHASES: ReadonlySet<string> = new Set(Object.values(DeliveryPhase));
const RUN_FORMAT = [
  "{{.Names}}",
  `{{.Label "${AgentContainerLabel.Issue}"}}`,
  `{{.Label "${AgentContainerLabel.Phase}"}}`,
  "{{.State}}",
  "{{.Status}}",
].join(FIELD_SEPARATOR);

function phaseOf(value: string | undefined): Phase | null {
  return value !== undefined && PHASES.has(value) ? (value as Phase) : null;
}

function parseRun(line: string): AgentRun | null {
  const [name = "", issue = "", phase, state, status = ""] =
    line.split(FIELD_SEPARATOR);
  const number = Number(issue);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return {
    name,
    issue: number,
    phase: phaseOf(phase),
    running: state === RUNNING_STATE,
    status,
  };
}

function parseExited(line: string, scope = ""): ExitedRun | null {
  const [name = "", issue = "", status = "", finishes = "", repository = ""] =
    line.split("\t");
  if (repository !== scope) return null;
  const number = Number(issue);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  if (!CONTAINER_NAME.test(name)) return null;
  const code = EXIT_STATUS.exec(status);
  return {
    name,
    issue: number,
    exitCode: code ? Number(code[1]) : null,
    ...(finishes ? { finishes } : {}),
  };
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
}

function issues(output: string): number[] {
  return output
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((issue) => Number.isSafeInteger(issue) && issue > 0);
}

/** Read-only container inventory. Scoped mode cannot recover legacy runs. */
export class DockerAgentInventory
  implements AgentRunsSourcePort, ExitedRunsPort
{
  private readonly scope: string;

  constructor(
    private readonly docker: string,
    protected readonly runner: CommandRunner = execFileRunner,
    brokerRepositoryId?: number,
  ) {
    if (brokerRepositoryId !== undefined)
      this.validateRepository(brokerRepositoryId);
    this.scope =
      brokerRepositoryId === undefined ? "" : String(brokerRepositoryId);
  }

  private validateRepository(id: number): void {
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new Error("Invalid broker repository ID");
  }

  private issueFilter(): string {
    return this.scope
      ? `label=${AgentContainerLabel.BrokerRepository}=${this.scope}`
      : `label=${AgentContainerLabel.Issue}`;
  }

  private finisherFilter(): string {
    return this.scope
      ? this.issueFilter()
      : `label=${AgentContainerLabel.Finishes}`;
  }

  async running(): Promise<readonly number[]> {
    const output = await this.runner(this.docker, [
      "ps",
      "--filter",
      this.issueFilter(),
      "--format",
      `{{.Label "${AgentContainerLabel.Issue}"}}`,
    ]);
    return issues(output);
  }

  /** Strict all-state inventory, never the lossy UI or running-only projection. */
  async retainedIssues(): Promise<readonly number[]> {
    if (!this.scope) throw new Error("Retention requires repository scope");
    const output = await this.runner(this.docker, [
      "ps",
      "--all",
      "--filter",
      this.issueFilter(),
      "--format",
      `{{.Label "${AgentContainerLabel.Issue}"}}\t{{.Label "${AgentContainerLabel.BrokerRepository}"}}`,
    ]);
    if (output === "") return [];
    const rows = output.endsWith("\n")
      ? output.slice(0, -1).split("\n")
      : output.split("\n");
    const issues = rows.map((row) => this.retainedIssue(row));
    return [...new Set(issues)];
  }

  private retainedIssue(row: string): number {
    const fields = row.split("\t");
    const [raw, scope] = fields;
    if (fields.length !== 2 || scope !== this.scope)
      throw new Error("Invalid scoped retention inventory");
    const issue = Number(raw);
    if (!Number.isSafeInteger(issue) || issue <= 0)
      throw new Error("Invalid retention issue");
    if (String(issue) !== raw) throw new Error("Noncanonical retention issue");
    return issue;
  }

  /** Every agent container, running or stopped. */
  async runs(): Promise<readonly AgentRun[]> {
    const output = await this.runner(this.docker, [
      "ps",
      "--all",
      "--filter",
      this.issueFilter(),
      "--format",
      RUN_FORMAT,
    ]);
    return output
      .split("\n")
      .map(parseRun)
      .filter((run): run is AgentRun => run !== null);
  }

  async exited(): Promise<readonly ExitedRun[]> {
    const output = await this.runner(this.docker, [
      "ps",
      "--all",
      "--filter",
      this.issueFilter(),
      "--filter",
      `status=${ContainerState.Exited}`,
      "--filter",
      `status=${ContainerState.Dead}`,
      "--format",
      EXITED_FORMAT,
    ]);
    return output
      .split("\n")
      .map((line) => parseExited(line, this.scope))
      .filter((run): run is ExitedRun => run !== null);
  }

  async finishers(): Promise<readonly string[]> {
    const output = await this.runner(this.docker, [
      "ps",
      "--all",
      "--filter",
      this.finisherFilter(),
      "--format",
      `{{.Label "${AgentContainerLabel.Finishes}"}}\t{{.Label "${AgentContainerLabel.BrokerRepository}"}}`,
    ]);
    return output
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([, repository = ""]) => repository === this.scope)
      .map(([name = ""]) => name.trim())
      .filter((name) => name !== "");
  }
}

/** Legacy Docker runtime. Never recovers a broker-only container. */
export class DockerAgentRuntime
  extends DockerAgentInventory
  implements AgentRuntimePort, RunFinisherPort
{
  constructor(
    private readonly options: DockerAgentRuntimeOptions,
    runner: CommandRunner = execFileRunner,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(options.docker, runner);
  }

  async start(
    { issue, phase }: AgentLaunch,
    model: string | null = null,
  ): Promise<void> {
    if (!Number.isSafeInteger(issue) || issue < 1)
      throw new Error(`Invalid issue: ${issue}`);
    if (model !== null && !MODEL_NAME.test(model))
      throw new Error(`Invalid model: ${model}`);
    await this.runner(this.options.docker, [
      "compose",
      "--file",
      this.options.composeFile,
      "run",
      "--detach",
      "--name",
      `${NAME_PREFIX}-${issue}-${phase}-${stamp(this.now())}`,
      "--label",
      `${AgentContainerLabel.Issue}=${issue}`,
      "--label",
      `${AgentContainerLabel.Phase}=${phase}`,
      // Claude Code reads its model from ANTHROPIC_MODEL (ADR-0013).
      ...(model ? ["--env", `ANTHROPIC_MODEL=${model}`] : []),
      this.options.service,
      String(issue),
    ]);
  }

  async finish({ issue, name }: ExitedRun): Promise<void> {
    if (!Number.isSafeInteger(issue) || issue < 1)
      throw new Error(`Invalid issue: ${issue}`);
    if (!CONTAINER_NAME.test(name)) throw new Error(`Invalid run: ${name}`);
    await this.runner(this.options.docker, [
      "compose",
      "--file",
      this.options.composeFile,
      "run",
      "--detach",
      "--name",
      `${NAME_PREFIX}-${issue}-${FINISH_PHASE}-${stamp(this.now())}`,
      "--label",
      `${AgentContainerLabel.Issue}=${issue}`,
      "--label",
      `${AgentContainerLabel.Finishes}=${name}`,
      this.options.service,
      FINISH_FLAG,
      String(issue),
    ]);
  }
}
