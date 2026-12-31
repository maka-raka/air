import { writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  GitHubPushApprovalIssuer,
  type PushApprovalWriter,
} from "../adapters/github/github-push-approval-issuer.js";
import {
  GitHubRestClient,
  type HttpRequest,
} from "../adapters/github/github-rest-client.js";
import { GitHubRepositoryHttpAdapter } from "../adapters/github/repository-http-adapter.js";
import type { PushRequest } from "../adapters/github/trusted-push-broker.js";
import { GitHubUserHttpAdapter } from "../adapters/github/user-http-adapter.js";
import { ContainedOneShot } from "../adapters/local/contained-one-shot.js";
import { HeldOutcome } from "../adapters/local/held-push-proposal-store.js";
import {
  OneShot,
  RuntimeComposePlan,
} from "../adapters/local/runtime-compose-plan.js";
import { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import type { RuntimeLock } from "../application/setup-runtime.js";
import {
  Ed25519RecordSigner,
  Ed25519RecordVerifier,
} from "../adapters/signature/record-signature.js";
import { required } from "./config.js";
import { ReviewMode } from "./push-review-cli.js";
import { planRuntimeRelease } from "./runtime-release-cli.js";
import { readPilotHost } from "./runtime-up-cli.js";

const Commit = /^[a-f0-9]{40}$/;
const PositiveId = /^[1-9][0-9]*$/;
const Export = "--export";
const ConfirmReviewed = "--confirm-reviewed";
const Managed =
  "<manifest-file> <approved-commit-sha> <role-env-directory> <issue>";
const ReviewUsage = `Usage: air push-review ${Managed} [--export <new-bundle-file>]`;
const ApproveUsage = `Usage: air push-approve ${Managed} <expected-head> <reviewed-new-head> --confirm-reviewed`;
/** The broker scans every 5 seconds; an approval lives 5 minutes. */
const OutcomeWaitMs = 90_000;
const OutcomePollMs = 3_000;
/** sign() never touches the store's directory; it names the container's. */
const ContainedApprovals = "/air/push/approvals";
const PrivateFile = 0o600;

type Held = Readonly<{
  issue: number;
  expectedHead: string;
  newHead: string;
  held: boolean;
  outcome: HeldOutcome;
}>;

type Managed = Readonly<{
  lock: RuntimeLock;
  directory: string;
  roles: RuntimeRoleEnvironments;
  snapshot: Awaited<ReturnType<RuntimeRoleEnvironments["snapshot"]>>;
  oneShot: ContainedOneShot;
  plan: (service: OneShot) => string;
}>;

function issueNumber(value: string | undefined, usage: string): number {
  if (!value || !PositiveId.test(value)) throw new Error(usage);
  const issue = Number(value);
  if (!Number.isSafeInteger(issue)) throw new Error(usage);
  return issue;
}

function sha(value: string | undefined): value is string {
  return value !== undefined && Commit.test(value);
}

function managedArgs(args: readonly string[], usage: string) {
  const [path, commit, directory, issue] = args;
  if (!path || !sha(commit)) throw new Error(usage);
  if (!directory || !isAbsolute(directory)) throw new Error(usage);
  return { path, commit, directory, issue: issueNumber(issue, usage) };
}

export function readPushReviewArgs(args: readonly string[]) {
  const managed = managedArgs(args, ReviewUsage);
  const rest = args.slice(4);
  if (rest.length === 0) return { ...managed, exportPath: undefined };
  const [flag, exportPath, ...extra] = rest;
  if (flag !== Export || extra.length !== 0) throw new Error(ReviewUsage);
  if (!exportPath || !isAbsolute(exportPath)) throw new Error(ReviewUsage);
  return { ...managed, exportPath };
}

export function readPushApproveArgs(args: readonly string[]) {
  const managed = managedArgs(args, ApproveUsage);
  const [expectedHead, newHead, confirmation, ...extra] = args.slice(4);
  if (confirmation !== ConfirmReviewed || extra.length !== 0)
    throw new Error(ApproveUsage);
  if (!sha(expectedHead) || !sha(newHead)) throw new Error(ApproveUsage);
  if (newHead === expectedHead) throw new Error(ApproveUsage);
  return { ...managed, expectedHead, newHead };
}

async function managed(
  path: string,
  commit: string,
  directory: string,
): Promise<Managed> {
  const { checkout, home, path: hostPath } = await readPilotHost();
  const lock = await planRuntimeRelease(resolve(checkout, path), commit);
  const roles = new RuntimeRoleEnvironments();
  const snapshot = await roles.snapshot(
    directory,
    checkout,
    lock.project.repository,
  );
  const settings = {
    repositoryId: snapshot.settings.repositoryId,
    approverPublicKey: required(
      snapshot.environment(RuntimeRole.Push),
      "AIR_PUSH_APPROVER_PUBLIC_KEY",
    ),
  };
  const composePlan = new RuntimeComposePlan();
  return {
    lock,
    directory,
    roles,
    snapshot,
    oneShot: new ContainedOneShot({
      project: lock.project.name,
      dockerSocket: snapshot.settings.dockerSocket,
      path: hostPath,
      home,
    }),
    plan: (service) => composePlan.renderOneShot(lock, service, settings),
  };
}

async function held(context: Managed, issue: number): Promise<Held> {
  const output = await context.oneShot.run(
    context.plan(OneShot.Review),
    OneShot.Review,
    [String(issue), ReviewMode.Json],
  );
  return JSON.parse(output.toString("utf8")) as Held;
}

/** `air push-review`: prints the held commit, or exports its bundle. */
export async function runPushReview(args: readonly string[]): Promise<string> {
  const input = readPushReviewArgs(args);
  const context = await managed(input.path, input.commit, input.directory);
  if (input.exportPath) {
    const bundle = await context.oneShot.run(
      context.plan(OneShot.Review),
      OneShot.Review,
      [String(input.issue), ReviewMode.Bundle],
    );
    await writeFile(input.exportPath, bundle, {
      flag: "wx",
      mode: PrivateFile,
    });
    return `Exported the held bundle to ${input.exportPath}. Fetch it into a separate clone; never into the project's checkout.`;
  }
  const review = await context.oneShot.run(
    context.plan(OneShot.Review),
    OneShot.Review,
    [String(input.issue)],
  );
  return review.toString("utf8");
}

/** Signs on this host and hands the record to the one-shot import service. */
class ContainedApprovalWriter implements PushApprovalWriter {
  constructor(
    private readonly context: Managed,
    private readonly signer: SignedPushApprovalStore,
  ) {}

  async approve(request: PushRequest, expiresAt: number): Promise<void> {
    const envelope = this.signer.sign(request, expiresAt);
    await this.context.oneShot.run(
      this.context.plan(OneShot.Approval),
      OneShot.Approval,
      [],
      Buffer.from(JSON.stringify(envelope)),
    );
  }
}

/** `air push-approve`: approves exactly the held, reviewed tuple. */
export async function runPushApprove(
  args: readonly string[],
  request: HttpRequest = (url, init) =>
    fetch(url, { ...init, redirect: "error" }),
): Promise<string> {
  const input = readPushApproveArgs(args);
  const context = await managed(input.path, input.commit, input.directory);
  const current = await held(context, input.issue);
  if (!current.held)
    throw new Error(`Nothing held for #${input.issue}: ${current.outcome}`);
  if (
    current.expectedHead !== input.expectedHead ||
    current.newHead !== input.newHead
  )
    throw new Error(
      `The held commit for #${input.issue} is ${current.expectedHead} -> ${current.newHead}; review that one`,
    );
  const poller = context.snapshot.environment(RuntimeRole.Poller);
  const [owner, repo] = context.lock.project.repository.split("/");
  const client = new GitHubRestClient({
    owner,
    repo,
    token: required(poller, "AIR_GITHUB_TOKEN"),
    request,
  });
  const users = new GitHubUserHttpAdapter(client);
  const operator = await users.byLogin(required(poller, "AIR_OPERATOR_LOGIN"));
  const agent = await users.byLogin(required(poller, "AIR_AGENT_LOGIN"));
  const push = context.snapshot.environment(RuntimeRole.Push);
  const repositoryId = context.snapshot.settings.repositoryId;
  const signer = new SignedPushApprovalStore({
    directory: ContainedApprovals,
    repositoryId,
    signer: Ed25519RecordSigner.fromBase64(
      await context.roles.approverSigningKey(context.directory),
      "AIR_PUSH_APPROVER_SIGNING_KEY",
    ),
    verifier: Ed25519RecordVerifier.fromBase64(
      required(push, "AIR_PUSH_APPROVER_PUBLIC_KEY"),
      "AIR_PUSH_APPROVER_PUBLIC_KEY",
    ),
  });
  await new GitHubPushApprovalIssuer(
    client,
    users,
    new GitHubRepositoryHttpAdapter(client),
    new ContainedApprovalWriter(context, signer),
    { repositoryId, operatorId: operator.id, agentId: agent.id },
  ).issue({
    repositoryId,
    issue: input.issue,
    ref: `refs/heads/air/issue-${input.issue}`,
    expectedHead: input.expectedHead,
    newHead: input.newHead,
  });
  return outcome(context, input.issue, input.newHead);
}

async function outcome(
  context: Managed,
  issue: number,
  newHead: string,
): Promise<string> {
  const deadline = Date.now() + OutcomeWaitMs;
  while (Date.now() < deadline) {
    await sleep(OutcomePollMs);
    const current = await held(context, issue);
    if (current.newHead !== newHead)
      return `Approved ${newHead}, but #${issue} now holds ${current.newHead}; review it.`;
    if (!current.held) return `#${issue} ${newHead}: ${current.outcome}`;
  }
  return `Approved #${issue} ${newHead}; the broker has not published it yet. Check air push-review before the approval expires.`;
}
