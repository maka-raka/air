#!/usr/bin/env node
import { RuntimeWorkerChannel } from "./runtime-worker-channel.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { isEntryPoint, positiveInteger, required, type Env } from "./config.js";
import { readModels, runLauncher } from "./launcher.js";
import {
  absolutePath,
  readBrokerAgentBaseConfig,
} from "./trusted-broker-agent-cli.js";
import {
  CommandBrokerControlClient,
  requireSeparateControlRoot,
} from "../adapters/local/command-broker-control.js";
import { ManagedBrokerSession } from "../adapters/local/managed-broker-session.js";
import type { AgentPlanLock } from "../adapters/local/broker-compose-plan.js";
import { RuntimeComposePlan } from "../adapters/local/runtime-compose-plan.js";
import { ContainedAgentPlan } from "../adapters/local/runtime-contained.js";
import { planRuntimeRelease } from "./runtime-release-cli.js";
import { composeTrustedBrokerQueue } from "./trusted-broker-queue-runtime.js";

export function readBrokerQueueConfig(env: Env) {
  if (env.AIR_AGENT_COMMAND_SOCKET_HOST?.trim())
    throw new Error("Queue launcher requires issue-specific command sockets");
  const base = readBrokerAgentBaseConfig(env);
  const commandSocketRoot = absolutePath(
    required(env, "AIR_COMMAND_SOCKET_ROOT"),
  );
  const commandControlDir = absolutePath(
    required(env, "AIR_COMMAND_CONTROL_DIR"),
  );
  requireSeparateControlRoot(commandSocketRoot, commandControlDir);
  return {
    ...base,
    commandSocketRoot,
    commandControlDir,
    launchDir: absolutePath(required(env, "AIR_LAUNCH_DIR")),
    maxRunning: positiveInteger(env, "AIR_AGENT_MAX", 2),
    intervalMs: positiveInteger(env, "AIR_LAUNCH_INTERVAL_MS", 5_000),
    models: readModels(env.AIR_AGENT_MODELS),
  };
}

const Managed = "--managed";
const ApprovedCommit = /^[0-9a-f]{40}$/;

export function readManagedQueueArgs(args: readonly string[]) {
  if (args.length === 0) return null;
  const [flag, manifest, commit, ...rest] = args;
  if (flag !== Managed || rest.length > 0)
    throw new Error("Unexpected queue arguments");
  if (!manifest || !commit)
    throw new Error("Expected managed manifest and approved commit");
  if (!ApprovedCommit.test(commit))
    throw new Error("Expected approved full commit SHA");
  return { manifest, commit };
}

/** A contained queue has no manifest or checkout (ADR-0018): the supervisor
 * passes the verified lock's agent plan identity in its environment. */
export function readContainedAgentPlan(env: Env): AgentPlanLock {
  return {
    project: {
      name: required(env, ContainedAgentPlan.project),
      repository: required(env, ContainedAgentPlan.origin),
    },
    release: { agent: required(env, ContainedAgentPlan.image) },
  };
}

type QueueConfig = ReturnType<typeof readBrokerQueueConfig>;
type ManagedArgs = ReturnType<typeof readManagedQueueArgs>;

// Contained agents reach the brokers' socket volumes by subpath; a
// supervised host queue bind-mounts the host sockets.
async function openSession(
  channel: RuntimeWorkerChannel,
  managed: ManagedArgs,
  env: Env,
  config: QueueConfig,
) {
  if (channel.contained)
    return new ManagedBrokerSession(undefined, undefined, (lock) =>
      new RuntimeComposePlan().renderAgent(lock),
    ).open(readContainedAgentPlan(env), config.docker);
  if (!managed) return null;
  return new ManagedBrokerSession().open(
    await planRuntimeRelease(managed.manifest, managed.commit),
    config.docker,
  );
}

async function main(): Promise<void> {
  const channel = new RuntimeWorkerChannel(
    RuntimeRole.Queue,
    process.argv.slice(2),
  );
  await channel.run(async () => {
    const managed = readManagedQueueArgs(channel.args);
    if (channel.supervised && !managed)
      throw new Error("Supervised queue requires verified managed release");
    if (channel.contained && managed)
      throw new Error("Contained queue takes no manifest");
    const env = await channel.environment();
    const config = readBrokerQueueConfig(env);
    const session = await openSession(channel, managed, env, config);
    try {
      await runQueue(
        session ? { ...config, docker: session.docker } : config,
        channel,
      );
      if (channel.contained) await sealForDrain(config);
    } finally {
      await session?.close();
    }
  });
}

// The host can't reach the control socket on a volume, so the contained
// queue seals provisioning itself after its last round. A failed seal fails
// the stop, and the supervisor then retains the brokers.
async function sealForDrain(config: QueueConfig): Promise<void> {
  await new CommandBrokerControlClient(
    config.commandControlDir,
    config.docker.repositoryId,
  ).sealForDrain();
}

async function runQueue(
  config: QueueConfig,
  channel: RuntimeWorkerChannel,
): Promise<void> {
  const dispatcher = composeTrustedBrokerQueue(config);
  await runLauncher(dispatcher, config.intervalMs, channel.signal, {
    results: ({ dispatched, recovered }) => {
      channel.ready();
      console.log(
        `AIR broker queue: ${dispatched.length} dispatch, ${recovered.length} recovery results`,
      );
    },
    failure: () => console.error("AIR broker queue: round refused"),
  });
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error("AIR broker queue: startup failed");
    process.exitCode = 1;
  });
