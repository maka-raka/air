import {
  composeIntegrityAdmission,
  type IntegrityConfig,
} from "./branch-integrity.js";
import { BrokerFailure } from "../adapters/local/trusted-push-broker.js";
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
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import {
  TrustedPushBroker,
  type BrokerDecision,
} from "../adapters/local/trusted-push-broker.js";
import { TrustedPushValidationPipeline } from "../adapters/local/trusted-push-validation-pipeline.js";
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

/**
 * Trusted-only composition root. No listener, agent CLI, or environment-file
 * loading. The caller is responsible for OS isolation and trusted ingress.
 * Never instantiate this runtime in the agent process.
 */
export class TrustedBrokerRuntime {
  private readonly broker: TrustedPushBroker;
  private readonly verifyIntegrity: () => Promise<void>;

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
    const approvals = new SignedPushApprovalStore({
      directory: options.approvalDirectory,
      repositoryId: repository.repositoryId,
      verifier: Ed25519RecordVerifier.fromBase64(
        options.approverPublicKey,
        "AIR_PUSH_APPROVER_PUBLIC_KEY",
      ),
      now: transport.now,
    });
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
    );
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
