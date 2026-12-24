#!/usr/bin/env node
import { RuntimeWorkerChannel } from "./runtime-worker-channel.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { isEntryPoint, positiveInteger, required, type Env } from "./config.js";
import { readModels, runLauncher } from "./launcher.js";
import {
  absolutePath,
  readBrokerAgentBaseConfig,
} from "./trusted-broker-agent-cli.js";
import { requireSeparateControlRoot } from "../adapters/local/command-broker-control.js";
import { ManagedBrokerSession } from "../adapters/local/managed-broker-session.js";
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

async function main(): Promise<void> {
  const channel = new RuntimeWorkerChannel(
    RuntimeRole.Queue,
    process.argv.slice(2),
  );
  await channel.run(async () => {
    const managed = readManagedQueueArgs(channel.args);
    if (channel.managed && !managed)
      throw new Error("Supervised queue requires verified managed release");
    const config = readBrokerQueueConfig(await channel.environment());
    const session = managed
      ? await new ManagedBrokerSession().open(
          await planRuntimeRelease(managed.manifest, managed.commit),
          config.docker,
        )
      : null;
    try {
      await runQueue(
        session ? { ...config, docker: session.docker } : config,
        channel,
      );
    } finally {
      await session?.close();
    }
  });
}

async function runQueue(
  config: ReturnType<typeof readBrokerQueueConfig>,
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
