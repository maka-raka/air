#!/usr/bin/env node
import { isAbsolute, resolve } from "node:path";
import {
  composeAgent,
  executeAgentInvocation,
  readAgentConfig,
  type AgentConfig,
} from "./agent-cli.js";
import { isEntryPoint, required, type Env } from "./config.js";
import { TrustedAgentCommandRuntime } from "./trusted-agent-command-runtime.js";
import { TrustedAgentCommandSocketServer } from "./trusted-agent-command-socket-server.js";
import {
  readIntegrityConfig,
  composeIntegrityAdmission,
} from "./branch-integrity.js";
import type { IntegrityConfig } from "./branch-integrity.js";
import { GitHubRestClient } from "../adapters/github/github-rest-client.js";
import { DeliveryMode } from "../domain/delivery-mode.js";
import { BrokerKind } from "../adapters/local/broker-identity-protocol.js";

export type TrustedAgentCommandConfig = Readonly<{
  agent: AgentConfig;
  repositoryId: number;
  issue: number;
  directory: string;
  integrity?: IntegrityConfig;
}>;

const PositiveDecimal = /^[1-9][0-9]*$/;
const ForbiddenCredentials = [
  "AIR_GITHUB_TOKEN",
  "AIR_OPERATOR_SIGNING_KEY",
  "AIR_DEPLOY_TOKEN",
  "AIR_DEPLOY_SIGNING_KEY",
  "AIR_PUSH_READ_TOKEN",
  "AIR_GITHUB_APP_PRIVATE_KEY",
  "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
  "AIR_GITHUB_APP_INSTALLATION_TOKEN",
  "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
  "AIR_AGENT_CHECKOUT_TOKEN",
  "AIR_PR_APP_PRIVATE_KEY_PEM",
  "GITHUB_APP_PRIVATE_KEY",
  "GH_APP_PRIVATE_KEY",
  "AIR_DEMO",
] as const;

function id(env: Env, name: string): number {
  const raw = required(env, name);
  const value = Number(raw);
  if (!PositiveDecimal.test(raw) || !Number.isSafeInteger(value))
    throw new Error(`Invalid ${name}`);
  return value;
}

function absolutePath(env: Env, name: string): string {
  const path = required(env, name);
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new Error(`${name} must be an absolute normalized path`);
  return path;
}

/** Trusted process only; neither the token nor signer goes to its client. */
export function readTrustedAgentCommandBaseConfig(env: Env) {
  const held = ForbiddenCredentials.filter((name) => env[name]?.trim());
  if (held.length > 0)
    throw new Error(`Agent command broker must not hold ${held.join(", ")}`);
  const auditLog = absolutePath(env, "AIR_AUDIT_LOG");
  const agent = readAgentConfig({ ...env, AIR_AUDIT_LOG: auditLog });
  const integrity = readIntegrityConfig(env, agent.mode);
  return {
    agent,
    ...(integrity ? { integrity } : {}),
    repositoryId: id(env, "AIR_AGENT_COMMAND_REPOSITORY_ID"),
  };
}

export function readTrustedAgentCommandConfig(
  env: Env,
): TrustedAgentCommandConfig {
  return {
    ...readTrustedAgentCommandBaseConfig(env),
    issue: id(env, "AIR_AGENT_COMMAND_ISSUE"),
    directory: absolutePath(env, "AIR_AGENT_COMMAND_SOCKET_DIR"),
  };
}

export function commandIntegrityGuard(
  config: Pick<
    TrustedAgentCommandConfig,
    "agent" | "repositoryId" | "integrity"
  >,
): () => Promise<void> {
  if (!config.integrity && config.agent.mode === DeliveryMode.Lite)
    throw new Error("Lite command broker requires integrity configuration");
  if (!config.integrity) return async () => {};
  const client = new GitHubRestClient({
    owner: config.agent.owner,
    repo: config.agent.repo,
    token: config.agent.token,
  });
  const admission = composeIntegrityAdmission(
    config.integrity,
    client,
    config.repositoryId,
    config.agent.operatorPublicKey,
  );
  return () => admission.verify();
}

export async function runTrustedAgentCommands(
  config: TrustedAgentCommandConfig,
  signal: AbortSignal,
): Promise<void> {
  const services = await composeAgent(
    config.agent,
    undefined,
    config.repositoryId,
  );
  const guard = commandIntegrityGuard(config);
  const runtime = new TrustedAgentCommandRuntime(
    config.issue,
    async (invocation) => {
      await guard();
      return executeAgentInvocation(services, invocation);
    },
  );
  const server = new TrustedAgentCommandSocketServer(
    config.directory,
    runtime,
    {
      kind: BrokerKind.Command,
      repositoryId: config.repositoryId,
      issue: config.issue,
    },
  );
  if (signal.aborted) return;
  await server.start();
  try {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      if (signal.aborted) resolve();
    });
  } finally {
    await server.stop();
  }
}

async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error("No arguments accepted");
  const config = readTrustedAgentCommandConfig(process.env);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  await runTrustedAgentCommands(config, controller.signal);
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error("AIR agent command broker: configuration or startup failed");
    process.exitCode = 1;
  });
