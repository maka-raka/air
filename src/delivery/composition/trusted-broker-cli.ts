#!/usr/bin/env node
import { RuntimeWorkerChannel } from "./runtime-worker-channel.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { readIntegrityConfig } from "./branch-integrity.js";
import { DeliveryModes } from "../domain/delivery-mode.js";
import { isEntryPoint, repository, required, type Env } from "./config.js";
import {
  TrustedBrokerRuntime,
  type TrustedBrokerRuntimeOptions,
} from "./trusted-broker-runtime.js";
import {
  TrustedBundlePushSocketServer,
  type TrustedBundleSocketOptions,
} from "./trusted-bundle-push-socket-server.js";

export type TrustedBrokerConfig = Readonly<{
  runtime: TrustedBrokerRuntimeOptions;
  socket: TrustedBundleSocketOptions;
}>;

const PrivateDirectory = 0o700;
/** How often held proposals are checked for an approval (ADR-0019 §1). */
const HeldScanIntervalMs = 5_000;
const PermissionMask = 0o777;
const PositiveDecimal = /^[1-9][0-9]*$/;
const ForbiddenCredentials = [
  "AIR_OPERATOR_SIGNING_KEY",
  "AIR_PUSH_APPROVER_SIGNING_KEY",
  "AIR_AGENT_TOKEN",
  "AIR_AGENT_SIGNING_KEY",
  "AIR_DEPLOY_TOKEN",
  "AIR_DEPLOY_SIGNING_KEY",
  "AIR_GITHUB_TOKEN",
  "AIR_GITHUB_APP_INSTALLATION_TOKEN",
  "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
  "AIR_AGENT_CHECKOUT_TOKEN",
  "AIR_PR_APP_PRIVATE_KEY_PEM",
] as const;

function id(env: Env, name: string): number {
  const raw = required(env, name);
  if (!PositiveDecimal.test(raw)) throw new Error(`Invalid ${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid ${name}`);
  return value;
}

function directory(env: Env, name: string): string {
  const path = required(env, name);
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new Error(`${name} must be an absolute normalized path`);
  return path;
}

/** No implicit .env loading and no agent/operator signing credentials. */
export function readTrustedBrokerConfig(env: Env): TrustedBrokerConfig {
  const held = ForbiddenCredentials.filter((name) => env[name]?.trim());
  if (held.length > 0)
    throw new Error(`Broker must not hold ${held.join(", ")}`);
  const repositoryId = id(env, "AIR_PUSH_REPOSITORY_ID");
  const integrity = readIntegrityConfig(env, DeliveryModes.parse(env.AIR_MODE));
  return {
    runtime: {
      ...repository(env),
      repositoryId,
      ...(integrity ? { integrity } : {}),
      readToken: required(env, "AIR_PUSH_READ_TOKEN"),
      quarantineRoot: directory(env, "AIR_PUSH_QUARANTINE_DIR"),
      approvalDirectory: directory(env, "AIR_PUSH_APPROVAL_DIR"),
      operatorPublicKey: required(env, "AIR_OPERATOR_PUBLIC_KEY"),
      approverPublicKey: required(env, "AIR_PUSH_APPROVER_PUBLIC_KEY"),
      appId: id(env, "AIR_GITHUB_APP_ID"),
      installationId: id(env, "AIR_GITHUB_APP_INSTALLATION_ID"),
      appPrivateKeyPem: required(env, "AIR_GITHUB_APP_PRIVATE_KEY_PEM"),
    },
    socket: {
      repositoryId,
      socketDirectory: directory(env, "AIR_PUSH_SOCKET_DIR"),
      ingressDirectory: directory(env, "AIR_PUSH_INGRESS_DIR"),
    },
  };
}

/** All directories are pre-provisioned under trusted ancestors, never mounted
 * into the agent. Refuse aliases, overlap and unsafe ownership before listen. */
export async function verifyTrustedBrokerDirectories(
  config: TrustedBrokerConfig,
): Promise<void> {
  const paths = [
    config.socket.socketDirectory,
    config.socket.ingressDirectory,
    config.runtime.quarantineRoot,
    config.runtime.approvalDirectory,
  ];
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Broker requires Unix ownership");
  for (const path of paths) {
    if ((await realpath(path)) !== path)
      throw new Error("Broker directory must not resolve through a symlink");
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== uid)
      throw new Error("Broker directory must be owned by the broker");
    if ((info.mode & PermissionMask) !== PrivateDirectory)
      throw new Error("Broker directory must be private");
    const overlaps = paths.filter(
      (other) => path === other || other.startsWith(path + sep),
    );
    if (overlaps.length !== 1)
      throw new Error("Broker directories must be separate");
  }
}

export async function runTrustedBroker(
  config: TrustedBrokerConfig,
  signal: AbortSignal,
  ready: () => void = () => undefined,
): Promise<void> {
  await verifyTrustedBrokerDirectories(config);
  const runtime = new TrustedBrokerRuntime(config.runtime);
  const server = new TrustedBundlePushSocketServer(config.socket, runtime);
  if (signal.aborted) return;
  await server.start();
  // A failed scan leaves every held proposal held; the next one retries.
  const scan = () => void runtime.scan().catch(() => undefined);
  const timer = setInterval(scan, HeldScanIntervalMs);
  try {
    scan();
    if (!signal.aborted) ready();
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      if (signal.aborted) resolve();
    });
  } finally {
    clearInterval(timer);
    await server.stop();
    await runtime.drain();
  }
}

async function main(): Promise<void> {
  const channel = new RuntimeWorkerChannel(
    RuntimeRole.Push,
    process.argv.slice(2),
  );
  await channel.run(async () => {
    if (channel.args.length !== 0) throw new Error("No arguments accepted");
    const config = readTrustedBrokerConfig(await channel.environment());
    await runTrustedBroker(config, channel.signal, () => channel.ready());
  });
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    // Crypto, filesystem and transport errors can contain sensitive input.
    console.error("AIR trusted broker: configuration or startup failed");
    process.exitCode = 1;
  });
