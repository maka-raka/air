#!/usr/bin/env node
import { isAbsolute, resolve } from "node:path";
import {
  DockerBrokerAgentRuntime,
  type BrokerAgentDockerOptions,
} from "../adapters/local/docker-broker-agent-runtime.js";
import { isEntryPoint, required, type Env } from "./config.js";
import {
  readTrustedCheckoutCredentialConfig,
  TrustedCheckoutCredentialRuntime,
} from "./trusted-checkout-credential-runtime.js";

const PositiveDecimal = /^[1-9][0-9]*$/;
const RepositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NetworkName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ProxyProtocol = "http:";
const ProxyRoot = "/";
const AgentLogin = /^[A-Za-z0-9-]+$/;

export function absolutePath(value: string): string {
  if (!isAbsolute(value) || resolve(value) !== value)
    throw new Error("Expected an absolute normalized path");
  return value;
}

function egressConfig(env: Env) {
  const egressNetwork = required(env, "AIR_BROKER_EGRESS_NETWORK");
  if (!NetworkName.test(egressNetwork))
    throw new Error("Invalid egress network");
  const proxy = new URL(required(env, "AIR_BROKER_EGRESS_PROXY"));
  if (proxy.protocol !== ProxyProtocol || !proxy.port)
    throw new Error("Expected explicit HTTP proxy port");
  if (proxy.username || proxy.password)
    throw new Error("Proxy credentials are not supported");
  if (proxy.search || proxy.hash) throw new Error("Invalid proxy URL");
  if (proxy.pathname !== ProxyRoot) throw new Error("Invalid proxy path");
  return { egressNetwork, egressProxy: proxy.origin };
}

/** Only trusted host configuration. No implicit env files or caller token. */
export function readBrokerAgentBaseConfig(env: Env) {
  if (env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim())
    throw new Error("Unexpected GitHub credential in provisioner");
  const checkout = readTrustedCheckoutCredentialConfig(env);
  const repository = required(env, "AIR_REPOSITORY");
  const login = required(env, "AIR_AGENT_LOGIN");
  if (!RepositoryName.test(repository) || !AgentLogin.test(login))
    throw new Error("Invalid repository or agent login");
  const anthropicApiKey = env.ANTHROPIC_API_KEY ?? "";
  const claudeOAuthToken = env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
  if (!anthropicApiKey.trim() && !claudeOAuthToken.trim())
    throw new Error("Missing Claude credential");
  const docker: Omit<BrokerAgentDockerOptions, "commandSocket"> = {
    ...egressConfig(env),
    composeFile: resolve("compose.broker-only.yaml"),
    dockerSocket: absolutePath(
      env.AIR_BROKER_DOCKER_SOCKET ?? "/var/run/docker.sock",
    ),
    pushSocket: absolutePath(required(env, "AIR_PUSH_SOCKET_HOST")),
    repository,
    login,
    repositoryId: checkout.repositoryId,
    anthropicApiKey,
    claudeOAuthToken,
    path: required(env, "PATH"),
    home: absolutePath(required(env, "HOME")),
  };
  return { checkout, docker };
}

export function readBrokerAgentLaunchConfig(env: Env) {
  const config = readBrokerAgentBaseConfig(env);
  return {
    ...config,
    docker: {
      ...config.docker,
      commandSocket: absolutePath(
        required(env, "AIR_AGENT_COMMAND_SOCKET_HOST"),
      ),
    },
  };
}

export function readBrokerAgentIssue(argv: readonly string[]): number {
  const [raw = ""] = argv;
  const issue = Number(raw);
  if (argv.length !== 1 || !PositiveDecimal.test(raw))
    throw new Error("Expected one positive issue number");
  if (!Number.isSafeInteger(issue)) throw new Error("Invalid issue");
  return issue;
}

async function main(): Promise<void> {
  const issue = readBrokerAgentIssue(process.argv.slice(2));
  const config = readBrokerAgentLaunchConfig(process.env);
  const docker = new DockerBrokerAgentRuntime(config.docker);
  await docker.verifyTransport(issue);
  const issuer = new TrustedCheckoutCredentialRuntime(config.checkout);
  const credential = await issuer.issue();
  if (!credential) throw new Error("No verified checkout credential");
  await docker.start(issue, credential);
  console.log(`AIR broker-only agent: container started for #${issue}`);
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error("AIR broker-only agent: configuration or launch failed");
    process.exitCode = 1;
  });
