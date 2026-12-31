import {
  composeIntegrityAdmission,
  type IntegrityConfig,
} from "./branch-integrity.js";
import { GitHubAppInstallationTokenIssuer } from "../adapters/github/github-app-installation-token-issuer.js";
import { GitHubAppQuarantinedPublisher } from "../adapters/github/github-app-quarantined-publisher.js";
import { GitHubFreshSeedSessionFactory } from "../adapters/github/github-fresh-seed-session-factory.js";
import { GitHubQuarantinePushEvidenceProvider } from "../adapters/github/github-quarantine-push-evidence-provider.js";
import {
  GitHubRestClient,
  type HttpRequest,
} from "../adapters/github/github-rest-client.js";
import type { PushRequest } from "../adapters/github/trusted-push-broker.js";
import {
  GitLeaseTransport,
  type GitLeaseCommand,
} from "../adapters/local/git-lease-transport.js";
import {
  HeldOutcome,
  HeldPushProposalStore,
  HoldResult,
  type HeldProposal,
} from "../adapters/local/held-push-proposal-store.js";
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import {
  SubmissionOutcome,
  type BundleSubmissionPort,
} from "../adapters/local/trusted-bundle-ingress.js";
import {
  BrokerFailure,
  TrustedPushBroker,
  type BrokerDecision,
} from "../adapters/local/trusted-push-broker.js";
import { PushDecisionReason } from "../adapters/github/push-authorization-policy.js";
import { TrustedPushValidationPipeline } from "../adapters/local/trusted-push-validation-pipeline.js";
import { QuarantinedReviewRenderer } from "../adapters/local/quarantined-review-renderer.js";
import { Ed25519RecordVerifier } from "../adapters/signature/record-signature.js";

export type TrustedBrokerRuntimeOptions = Readonly<{
  owner: string;
  repo: string;
  repositoryId: number;
  integrity?: IntegrityConfig;
  readToken: string;
  quarantineRoot: string;
  approvalDirectory: string;
  /** Verifies the integrity checkpoint the poller signs. */
  operatorPublicKey: string;
  /** Verifies push approvals, and nothing else (ADR-0019 §2). */
  approverPublicKey: string;
  appId: number;
  installationId: number;
  appPrivateKeyPem: string;
}>;

/** Trusted ingress resolves the bundle path; agents cannot select host paths. */
export type TrustedBrokerInput = Readonly<{
  bundlePath: string;
  proposal: PushRequest;
}>;

type TrustedBrokerTransport = Readonly<{
  request?: HttpRequest;
  git?: GitLeaseCommand;
  now?: () => number;
}>;

/** Failures a later scan can get past: the held proposal stays held. */
const Retryable: ReadonlySet<string> = new Set([
  BrokerFailure.EvidenceUnavailable,
  BrokerFailure.QuarantineUnavailable,
]);
const Uncertainty: ReadonlySet<string> = new Set([
  BrokerFailure.PublicationFailed,
  BrokerFailure.QuarantineCleanupFailed,
]);

/**
 * Trusted-only composition root. No listener, agent CLI, or environment-file
 * loading. The caller is responsible for OS isolation and trusted ingress.
 * Never instantiate this runtime in the agent process.
 */
export class TrustedBrokerRuntime implements BundleSubmissionPort {
  private readonly broker: TrustedPushBroker;
  private readonly verifyIntegrity: () => Promise<void>;
  private readonly approvals: SignedPushApprovalStore;
  private readonly held: HeldPushProposalStore;
  /** One staging or publication at a time, across uploads and scans. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    options: TrustedBrokerRuntimeOptions,
    transport: TrustedBrokerTransport = {},
  ) {
    if (options.approverPublicKey === options.operatorPublicKey)
      throw new Error("Push approvals need their own key");
    const repository = {
      owner: options.owner,
      repo: options.repo,
      repositoryId: options.repositoryId,
    };
    const request: HttpRequest =
      transport.request ??
      ((url, init) => fetch(url, { ...init, redirect: "error" }));
    const client = new GitHubRestClient({
      ...repository,
      token: options.readToken,
      request,
    });
    const admission = options.integrity
      ? composeIntegrityAdmission(
          options.integrity,
          client,
          repository.repositoryId,
          options.operatorPublicKey,
        )
      : undefined;
    this.verifyIntegrity = admission
      ? () => admission.verify()
      : async () => {};
    const approvals = (this.approvals = new SignedPushApprovalStore({
      directory: options.approvalDirectory,
      repositoryId: repository.repositoryId,
      verifier: Ed25519RecordVerifier.fromBase64(
        options.approverPublicKey,
        "AIR_PUSH_APPROVER_PUBLIC_KEY",
      ),
      now: transport.now,
    }));
    this.held = new HeldPushProposalStore(
      options.quarantineRoot,
      repository.repositoryId,
      transport.now,
    );
    const evidence = new GitHubQuarantinePushEvidenceProvider(
      client,
      approvals,
      repository.repositoryId,
    );
    const sessions = new GitHubFreshSeedSessionFactory(
      {
        ...repository,
        root: options.quarantineRoot,
        readToken: options.readToken,
        request,
      },
      transport.git,
    );
    const issuer = new GitHubAppInstallationTokenIssuer({
      repositoryId: repository.repositoryId,
      appId: options.appId,
      installationId: options.installationId,
      privateKeyPem: options.appPrivateKeyPem,
      request,
      now: transport.now,
    });
    const publisher = new GitHubAppQuarantinedPublisher(
      { ...repository, request, now: transport.now },
      issuer,
      new GitLeaseTransport(transport.git),
    );
    this.broker = new TrustedPushBroker(
      evidence,
      sessions,
      new TrustedPushValidationPipeline(),
      {
        publish: async (path, proposal) => {
          await this.verifyIntegrity();
          return publisher.publish(path, proposal);
        },
      },
      new QuarantinedReviewRenderer(),
    );
  }

  /**
   * An approved bundle is published now; an unapproved one that passes every
   * check is held for approval (ADR-0019 §1).
   */
  async submit(input: TrustedBrokerInput): Promise<SubmissionOutcome> {
    return this.serial(async () => {
      if (await this.approved(input.proposal)) {
        const decision = await this.publish(input);
        await this.settle(input.proposal, decision);
        return this.submission(decision);
      }
      if (!(await this.integrityAllowed())) return SubmissionOutcome.Denied;
      const decision = await this.broker.hold(this.request(input));
      if (!decision.allowed) return this.submission(decision);
      const held = await this.held.hold(
        input.bundlePath,
        input.proposal,
        decision.review,
      );
      if (held === HoldResult.Full) return SubmissionOutcome.Full;
      return SubmissionOutcome.Held;
    });
  }

  /** Publishes held proposals that are now approved and ends expired ones. */
  async scan(): Promise<void> {
    await this.serial(async () => {
      for (const item of await this.held.pending()) await this.release(item);
    });
  }

  /** Resolves once no upload or scan is running. */
  async drain(): Promise<void> {
    await this.queue;
  }

  async evaluate(input: TrustedBrokerInput): Promise<BrokerDecision> {
    if (!(await this.integrityAllowed()))
      return { allowed: false, reason: BrokerFailure.EvidenceUnavailable };
    return this.broker.evaluate(this.request(input));
  }

  async publish(input: TrustedBrokerInput): Promise<BrokerDecision> {
    if (!(await this.integrityAllowed()))
      return { allowed: false, reason: BrokerFailure.EvidenceUnavailable };
    return this.broker.publish(this.request(input));
  }

  private async release(item: HeldProposal): Promise<void> {
    if (this.held.expired(item))
      return this.held.settle(item.proposal, HeldOutcome.Expired);
    if (!(await this.approved(item.proposal))) return;
    const decision = await this.publish(item);
    await this.settle(item.proposal, decision);
  }

  /** Records the end of a held proposal with this tuple, if there is one. */
  private async settle(
    proposal: PushRequest,
    decision: BrokerDecision,
  ): Promise<void> {
    const outcome = this.heldOutcome(decision);
    if (outcome) await this.held.settle(proposal, outcome);
  }

  private heldOutcome(decision: BrokerDecision): HeldOutcome | null {
    if (decision.allowed) return HeldOutcome.Published;
    if (Retryable.has(decision.reason)) return null;
    if (Uncertainty.has(decision.reason)) return HeldOutcome.Uncertain;
    if (decision.reason === PushDecisionReason.StaleHead)
      return HeldOutcome.Stale;
    return HeldOutcome.Refused;
  }

  private submission(decision: BrokerDecision): SubmissionOutcome {
    if (decision.allowed) return SubmissionOutcome.Published;
    if (Uncertainty.has(decision.reason)) return SubmissionOutcome.Unavailable;
    return SubmissionOutcome.Denied;
  }

  private async approved(proposal: PushRequest): Promise<boolean> {
    try {
      const approval = await this.approvals.approved(proposal);
      if (!approval) return false;
      if (approval.expectedHead !== proposal.expectedHead) return false;
      return approval.approvedCommit === proposal.newHead;
    } catch {
      return false;
    }
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async integrityAllowed(): Promise<boolean> {
    try {
      await this.verifyIntegrity();
      return true;
    } catch {
      return false;
    }
  }

  private request(input: TrustedBrokerInput) {
    return {
      bundlePath: input.bundlePath,
      proposal: { ...input.proposal, changedPaths: [] },
    };
  }
}
