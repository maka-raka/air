#!/usr/bin/env node
import { GitHubAppPullRequestTokenIssuer } from "../adapters/github/github-app-installation-token-issuer.js";
import {
  GitHubIssuePullRequestProvisioner,
  PullRequestProvisionStatus,
  type PullRequestProvisionInput,
  type PullRequestProvisionResult,
} from "../adapters/github/github-issue-pull-request-provisioner.js";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";
import { isEntryPoint, repository, required, type Env } from "./config.js";

const PositiveDecimal = /^[1-9][0-9]*$/;
const Sha = /^[a-f0-9]{40}$/;
const ForbiddenCredentials = [
  "AIR_GITHUB_TOKEN",
  "AIR_OPERATOR_SIGNING_KEY",
  "AIR_AGENT_TOKEN",
  "AIR_AGENT_SIGNING_KEY",
  "AIR_DEPLOY_TOKEN",
  "AIR_DEPLOY_SIGNING_KEY",
  "AIR_PUSH_READ_TOKEN",
  "AIR_GITHUB_APP_PRIVATE_KEY",
  "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
  "AIR_GITHUB_APP_INSTALLATION_TOKEN",
  "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
  "AIR_AGENT_CHECKOUT_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "GH_APP_PRIVATE_KEY",
] as const;

function id(env: Env, name: string): number {
  const raw = required(env, name);
  const value = Number(raw);
  if (!PositiveDecimal.test(raw) || !Number.isSafeInteger(value))
    throw new Error(`Invalid ${name}`);
  return value;
}

/** Dedicated trusted environment; no env-file loading or inherited writer. */
export function readPullRequestProvisionConfig(env: Env) {
  const held = ForbiddenCredentials.filter((name) => env[name]?.trim());
  if (held.length > 0)
    throw new Error(`PR provisioner must not hold ${held.join(", ")}`);
  return {
    ...repository(env),
    repositoryId: id(env, "AIR_PR_REPOSITORY_ID"),
    appId: id(env, "AIR_PR_APP_ID"),
    installationId: id(env, "AIR_PR_APP_INSTALLATION_ID"),
    privateKeyPem: required(env, "AIR_PR_APP_PRIVATE_KEY_PEM"),
  };
}

export function readPullRequestProvisionArgs(
  argv: readonly string[],
): PullRequestProvisionInput {
  const [raw = "", expectedHead = "", expectedBase = ""] = argv;
  const issue = Number(raw);
  if (argv.length !== 3 || !PositiveDecimal.test(raw))
    throw new Error("Expected <issue> <expected-head-sha> <expected-base-sha>");
  if (!Number.isSafeInteger(issue)) throw new Error("Invalid issue");
  if (!Sha.test(expectedHead) || !Sha.test(expectedBase))
    throw new Error("Invalid commit SHA");
  if (expectedHead === expectedBase)
    throw new Error("Head and base must differ");
  return { issue, expectedHead, expectedBase };
}

type Transport = Readonly<{
  request?: HttpRequest;
  now?: () => number;
}>;

export async function runPullRequestProvision(
  config: ReturnType<typeof readPullRequestProvisionConfig>,
  input: PullRequestProvisionInput,
  transport: Transport = {},
): Promise<PullRequestProvisionResult> {
  const issuer = new GitHubAppPullRequestTokenIssuer({
    repositoryId: config.repositoryId,
    appId: config.appId,
    installationId: config.installationId,
    privateKeyPem: config.privateKeyPem,
    request: transport.request,
    now: transport.now,
  });
  const provisioner = new GitHubIssuePullRequestProvisioner(
    {
      owner: config.owner,
      repo: config.repo,
      repositoryId: config.repositoryId,
    },
    issuer,
    transport,
  );
  return provisioner.provision(input);
}

async function main(): Promise<void> {
  const input = readPullRequestProvisionArgs(process.argv.slice(2));
  const config = readPullRequestProvisionConfig(process.env);
  const result = await runPullRequestProvision(config, input);
  if ("number" in result) {
    console.log(`AIR trusted PR: ${result.status} #${result.number}`);
    return;
  }
  console.error(
    `AIR trusted PR: ${result.status}; inspect remote state before retry`,
  );
  process.exitCode = 1;
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error("AIR trusted PR: configuration or provisioning failed");
    process.exitCode = 1;
  });
