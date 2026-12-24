#!/usr/bin/env node
import { RuntimeWorkerChannel } from "./runtime-worker-channel.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { composeAgent, executeAgentInvocation } from "./agent-cli.js";
import { isEntryPoint, positiveInteger, required, type Env } from "./config.js";
import {
  commandIntegrityGuard,
  readTrustedAgentCommandBaseConfig,
} from "./trusted-agent-command-cli.js";
import { requireSeparateControlRoot } from "../adapters/local/command-broker-control.js";
import { TrustedCommandBrokerLifecycle } from "./trusted-command-broker-lifecycle.js";
import { TrustedCommandBrokerControlServer } from "./trusted-command-broker-control-server.js";

export function readCommandBrokerServiceConfig(env: Env) {
  if (
    env.AIR_AGENT_COMMAND_ISSUE?.trim() ||
    env.AIR_AGENT_COMMAND_SOCKET_DIR?.trim()
  )
    throw new Error("Service requires dynamic issue scope");
  const commandRoot = required(env, "AIR_COMMAND_SOCKET_ROOT");
  const controlDir = required(env, "AIR_COMMAND_CONTROL_DIR");
  requireSeparateControlRoot(commandRoot, controlDir);
  return {
    ...readTrustedAgentCommandBaseConfig(env),
    commandRoot,
    controlDir,
    maxActive: positiveInteger(env, "AIR_COMMAND_BROKER_MAX", 32),
  };
}

type Config = ReturnType<typeof readCommandBrokerServiceConfig>;

/** Explicit trusted process; operator must quiesce the launcher and agents before stopping. */
export async function runCommandBrokerService(
  config: Config,
  signal: AbortSignal,
  ready: () => void = () => undefined,
): Promise<void> {
  if (signal.aborted) return;
  const services = await composeAgent(
    config.agent,
    undefined,
    config.repositoryId,
  );
  const guard = commandIntegrityGuard(config);
  const manager = new TrustedCommandBrokerLifecycle(
    config.commandRoot,
    config.repositoryId,
    async (invocation) => {
      await guard();
      return executeAgentInvocation(services, invocation);
    },
    config.maxActive,
    guard,
  );
  const control = new TrustedCommandBrokerControlServer(
    config.controlDir,
    config.repositoryId,
    manager,
  );
  if (signal.aborted) return;
  await control.start();
  try {
    if (!signal.aborted) ready();
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      if (signal.aborted) resolve();
    });
  } finally {
    await control.stop();
    await manager.stopAll();
  }
}

async function main(): Promise<void> {
  const channel = new RuntimeWorkerChannel(
    RuntimeRole.Command,
    process.argv.slice(2),
  );
  await channel.run(async () => {
    if (channel.args.length !== 0) throw new Error("No arguments accepted");
    const config = readCommandBrokerServiceConfig(await channel.environment());
    await runCommandBrokerService(config, channel.signal, () =>
      channel.ready(),
    );
  });
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error(
      "AIR command broker service: configuration or operation failed",
    );
    process.exitCode = 1;
  });
