#!/usr/bin/env node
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
  const managed = readManagedQueueArgs(process.argv.slice(2));
  const config = readBrokerQueueConfig(process.env);
  const session = managed
    ? await new ManagedBrokerSession().open(
        await planRuntimeRelease(managed.manifest, managed.commit),
        config.docker,
      )
    : null;
  try {
    await runQueue(session ? { ...config, docker: session.docker } : config);
  } finally {
    await session?.close();
  }
}

async function runQueue(
  config: ReturnType<typeof readBrokerQueueConfig>,
): Promise<void> {
  const dispatcher = composeTrustedBrokerQueue(config);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  await runLauncher(dispatcher, config.intervalMs, controller.signal, {
    results: ({ dispatched, recovered }) =>
      console.log(
        `AIR broker queue: ${dispatched.length} dispatch, ${recovered.length} recovery results`,
      ),
    failure: () => console.error("AIR broker queue: round refused"),
  });
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error("AIR broker queue: startup failed");
    process.exitCode = 1;
  });
