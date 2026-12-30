#!/usr/bin/env node
import {
  GitHubPushApprovalIssuer,
  type PushApprovalIdentity,
} from "../adapters/github/github-push-approval-issuer.js";
import {
  GitHubRestClient,
  type HttpRequest,
} from "../adapters/github/github-rest-client.js";
import { GitHubRepositoryHttpAdapter } from "../adapters/github/repository-http-adapter.js";
import type { PushRequest } from "../adapters/github/trusted-push-broker.js";
import { GitHubUserHttpAdapter } from "../adapters/github/user-http-adapter.js";
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import {
  Ed25519RecordSigner,
  Ed25519RecordVerifier,
} from "../adapters/signature/record-signature.js";
import { isEntryPoint, repository, required, type Env } from "./config.js";

const ConfirmReviewed = "--confirm-reviewed";
const PositiveId = /^[1-9][0-9]*$/;
const Sha = /^[a-f0-9]{40}$/;
const Usage =
  "Usage: push-approval-cli <issue> <expected-head> <reviewed-new-head> --confirm-reviewed";

type Config = Readonly<{
  owner: string;
  repo: string;
  token: string;
  identity: PushApprovalIdentity;
  directory: string;
  signingKey: string;
  publicKey: string;
}>;

function id(value: string): number {
  const parsed = Number(value);
  if (!PositiveId.test(value) || !Number.isSafeInteger(parsed))
    throw new Error("Invalid numeric identity");
  return parsed;
}

export function readPushApprovalConfig(env: Env): Config {
  return {
    ...repository(env),
    token: required(env, "AIR_GITHUB_TOKEN"),
    identity: {
      repositoryId: id(required(env, "AIR_PUSH_REPOSITORY_ID")),
      operatorId: id(required(env, "AIR_PUSH_OPERATOR_ID")),
      agentId: id(required(env, "AIR_PUSH_AGENT_ID")),
    },
    directory: required(env, "AIR_PUSH_APPROVAL_DIR"),
    signingKey: required(env, "AIR_PUSH_APPROVER_SIGNING_KEY"),
    publicKey: required(env, "AIR_PUSH_APPROVER_PUBLIC_KEY"),
  };
}

export function parsePushApprovalArgs(
  argv: readonly string[],
  repositoryId: number,
): PushRequest {
  const [issueText, expectedHead, newHead, confirmation] = argv;
  if (argv.length !== 4 || confirmation !== ConfirmReviewed)
    throw new Error(Usage);
  const issue = id(issueText);
  if (!Sha.test(expectedHead) || !Sha.test(newHead))
    throw new Error("Approval requires full commit SHAs");
  if (expectedHead === newHead)
    throw new Error("Approval requires a new commit");
  return {
    repositoryId,
    issue,
    ref: `refs/heads/air/issue-${issue}`,
    expectedHead,
    newHead,
  };
}

/** No automatic environment-file loading or agent CLI registration. */
export function composePushApproval(
  config: Config,
  request?: HttpRequest,
  now: () => number = Date.now,
): GitHubPushApprovalIssuer {
  const client = new GitHubRestClient({
    owner: config.owner,
    repo: config.repo,
    token: config.token,
    request:
      request ?? ((url, init) => fetch(url, { ...init, redirect: "error" })),
  });
  const signer = Ed25519RecordSigner.fromBase64(
    config.signingKey,
    "AIR_PUSH_APPROVER_SIGNING_KEY",
  );
  const verifier = Ed25519RecordVerifier.fromBase64(
    config.publicKey,
    "AIR_PUSH_APPROVER_PUBLIC_KEY",
  );
  return new GitHubPushApprovalIssuer(
    client,
    new GitHubUserHttpAdapter(client),
    new GitHubRepositoryHttpAdapter(client),
    new SignedPushApprovalStore({
      directory: config.directory,
      repositoryId: config.identity.repositoryId,
      signer,
      verifier,
      now,
    }),
    config.identity,
    now,
  );
}

async function main(): Promise<void> {
  const config = readPushApprovalConfig(process.env);
  const proposal = parsePushApprovalArgs(
    process.argv.slice(2),
    config.identity.repositoryId,
  );
  await composePushApproval(config).issue(proposal);
  console.log(
    `Recorded push approval for issue #${proposal.issue}: ${proposal.newHead}`,
  );
}

if (isEntryPoint(import.meta.url))
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Approval refused");
    process.exitCode = 1;
  });
