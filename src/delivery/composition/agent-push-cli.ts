import type { PushRequest } from "../adapters/github/trusted-push-broker.js";
import {
  AgentPushSocketClient,
  type AgentPushResult,
  type PushBundlePublisher,
} from "../adapters/local/agent-push-socket-client.js";
import {
  GitPushBundleBuilder,
  type PushBundleBuilder,
} from "../adapters/local/git-push-bundle-builder.js";
import { required, type Env } from "./config.js";

const PositiveId = /^[1-9][0-9]*$/;
const Sha = /^[a-f0-9]{40}$/;

function id(value: string): number {
  const parsed = Number(value);
  if (!PositiveId.test(value) || !Number.isSafeInteger(parsed))
    throw new Error("Invalid push identity");
  return parsed;
}

export function parseAgentPushArgs(
  argv: readonly string[],
  repositoryId: number,
): PushRequest {
  const [issueText, expectedHead, newHead] = argv;
  if (argv.length !== 3)
    throw new Error(
      "Usage: air push <issue> <expected-head> <reviewed-new-head>",
    );
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
    throw new Error("Invalid push repository identity");
  const issue = id(issueText);
  if (!Sha.test(expectedHead) || !Sha.test(newHead))
    throw new Error("Push requires full commit SHAs");
  if (expectedHead === newHead) throw new Error("Push requires a new commit");
  return Object.freeze({
    repositoryId,
    issue,
    ref: `refs/heads/air/issue-${issue}`,
    expectedHead,
    newHead,
  });
}

/** Technical orchestration only. The broker owns every authorization rule. */
export class AgentPushCommand {
  constructor(
    private readonly builder: PushBundleBuilder,
    private readonly publisher: PushBundlePublisher,
  ) {}

  async execute(proposal: PushRequest): Promise<AgentPushResult> {
    const snapshot = Object.freeze({ ...proposal });
    const bundle = await this.builder.build(snapshot);
    return this.publisher.publish(snapshot, bundle);
  }
}

/** Only explicit agent configuration, no token or automatic env-file loading. */
export async function runAgentPush(
  argv: readonly string[],
  env: Env,
  checkout: string,
): Promise<AgentPushResult> {
  const repositoryId = id(required(env, "AIR_PUSH_REPOSITORY_ID"));
  const socketPath = required(env, "AIR_PUSH_SOCKET");
  const proposal = parseAgentPushArgs(argv, repositoryId);
  const command = new AgentPushCommand(
    new GitPushBundleBuilder(checkout),
    new AgentPushSocketClient(socketPath),
  );
  return command.execute(proposal);
}
