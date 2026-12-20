#!/usr/bin/env node
import { isEntryPoint, positiveInteger, required, type Env } from "./config.js";
import { readModels, runLauncher } from "./launcher.js";
import {
  absolutePath,
  readBrokerAgentBaseConfig,
} from "./trusted-broker-agent-cli.js";
import { requireSeparateControlRoot } from "../adapters/local/command-broker-control.js";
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

async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error("Unexpected arguments");
  const config = readBrokerQueueConfig(process.env);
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
