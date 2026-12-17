#!/usr/bin/env node
import { GitHubAppInstallationTokenIssuer } from "../adapters/github/github-app-installation-token-issuer.js";
import {
  BranchProvisionResult,
  GitHubIssueBranchProvisioner,
} from "../adapters/github/github-issue-branch-provisioner.js";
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
  "AIR_GITHUB_APP_INSTALLATION_TOKEN",
  "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM",
  "AIR_AGENT_CHECKOUT_TOKEN",
  "AIR_PR_APP_PRIVATE_KEY_PEM",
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

/** Trusted operator process only: no implicit dotenv, socket or agent entry. */
export function readBranchProvisionConfig(env: Env) {
  const held = ForbiddenCredentials.filter((name) => env[name]?.trim());
  if (held.length > 0)
    throw new Error(`Branch provisioner must not hold ${held.join(", ")}`);
  return {
    ...repository(env),
    repositoryId: id(env, "AIR_PUSH_REPOSITORY_ID"),
    readToken: required(env, "AIR_PUSH_READ_TOKEN"),
    appId: id(env, "AIR_GITHUB_APP_ID"),
    installationId: id(env, "AIR_GITHUB_APP_INSTALLATION_ID"),
    privateKeyPem: required(env, "AIR_GITHUB_APP_PRIVATE_KEY_PEM"),
  };
}

export function readBranchProvisionArgs(argv: readonly string[]) {
  const [issueText = "", expectedBase = ""] = argv;
  const issue = Number(issueText);
  if (argv.length !== 2 || !PositiveDecimal.test(issueText))
    throw new Error("Expected <issue> <expected-default-head-sha>");
  if (!Number.isSafeInteger(issue) || !Sha.test(expectedBase))
    throw new Error("Invalid issue or base SHA");
  return { issue, expectedBase };
}

type Transport = Readonly<{
  request?: HttpRequest;
  now?: () => number;
}>;

export async function runBranchProvision(
  config: ReturnType<typeof readBranchProvisionConfig>,
  args: ReturnType<typeof readBranchProvisionArgs>,
  transport: Transport = {},
): Promise<BranchProvisionResult> {
  const issuer = new GitHubAppInstallationTokenIssuer({
    appId: config.appId,
    installationId: config.installationId,
    privateKeyPem: config.privateKeyPem,
    repositoryId: config.repositoryId,
    request: transport.request,
    now: transport.now,
  });
  const provisioner = new GitHubIssueBranchProvisioner(
    {
      owner: config.owner,
      repo: config.repo,
      repositoryId: config.repositoryId,
    },
    config.readToken,
    issuer,
    transport,
  );
  return provisioner.provision(args.issue, args.expectedBase);
}

async function main(): Promise<void> {
  const args = readBranchProvisionArgs(process.argv.slice(2));
  const config = readBranchProvisionConfig(process.env);
  const result = await runBranchProvision(config, args);
  if (result === BranchProvisionResult.Refused)
    throw new Error("Branch provision refused");
  console.log(`AIR trusted branch: ${result} for #${args.issue}`);
}

if (isEntryPoint(import.meta.url))
  main().catch(() => {
    console.error("AIR trusted branch: configuration or provisioning failed");
    process.exitCode = 1;
  });
