import {
  PushAuthorizationPolicy,
  type PushEvidence,
  type PushProposal,
} from "../github/push-authorization-policy.js";
import type { QuarantinedPushPublicationPort } from "./quarantined-git-publisher.js";
import {
  TrustedPushValidationPipeline,
  type TrustedValidationDecision,
} from "./trusted-push-validation-pipeline.js";

export const BrokerFailure = {
  EvidenceUnavailable: "evidence-unavailable",
  ValidationFailed: "validation-failed",
  PublicationFailed: "publication-failed",
} as const;

export type BrokerFailure = (typeof BrokerFailure)[keyof typeof BrokerFailure];

export type BrokerDecision =
  | TrustedValidationDecision
  | Readonly<{ allowed: false; reason: BrokerFailure }>;

export type TrustedPushRequest = Readonly<{
  bundlePath: string;
  quarantineRepository: string;
  proposal: PushProposal;
}>;

/**
 * This port must be implemented only by a trusted, independently
 * authenticated environment. Never construct evidence from agent input.
 */
export abstract class TrustedPushEvidenceProvider {
  abstract load(proposal: PushProposal): Promise<PushEvidence | null>;
}

/**
 * Trusted-only broker. Evaluation does not publish; publication requires an
 * explicitly injected port and reuses the exact validated proposal.
 */
export class TrustedPushBroker {
  constructor(
    private readonly evidenceProvider: TrustedPushEvidenceProvider,
    private readonly validation = new TrustedPushValidationPipeline(),
    private readonly publisher?: QuarantinedPushPublicationPort,
  ) {}

  /** No publish capability is available unless a trusted composition supplies it. */
  async publish(request: TrustedPushRequest): Promise<BrokerDecision> {
    if (!this.publisher) {
      return { allowed: false, reason: BrokerFailure.PublicationFailed };
    }
    const snapshot = this.snapshot(request);
    const decision = await this.evaluate(snapshot);
    if (!decision.allowed) return decision;
    const fresh = await this.loadEvidence(snapshot.proposal);
    if (!fresh)
      return { allowed: false, reason: BrokerFailure.EvidenceUnavailable };
    const authorized = new PushAuthorizationPolicy().authorize(
      snapshot.proposal,
      fresh,
    );
    if (!authorized.allowed) return authorized;
    try {
      const published = await this.publisher.publish(
        snapshot.quarantineRepository,
        snapshot.proposal,
      );
      return published
        ? { allowed: true }
        : { allowed: false, reason: BrokerFailure.PublicationFailed };
    } catch {
      return { allowed: false, reason: BrokerFailure.PublicationFailed };
    }
  }

  private snapshot(request: TrustedPushRequest): TrustedPushRequest {
    const proposal = Object.freeze({
      repositoryId: request.proposal.repositoryId,
      issue: request.proposal.issue,
      ref: request.proposal.ref,
      expectedHead: request.proposal.expectedHead,
      newHead: request.proposal.newHead,
      changedPaths: Object.freeze([]),
    });
    return Object.freeze({
      bundlePath: request.bundlePath,
      quarantineRepository: request.quarantineRepository,
      proposal,
    });
  }

  private async loadEvidence(
    proposal: PushProposal,
  ): Promise<PushEvidence | null> {
    try {
      return await this.evidenceProvider.load(proposal);
    } catch {
      return null;
    }
  }

  async evaluate(request: TrustedPushRequest): Promise<BrokerDecision> {
    const evidence = await this.loadEvidence(request.proposal);
    if (!evidence) {
      return { allowed: false, reason: BrokerFailure.EvidenceUnavailable };
    }
    try {
      return await this.validation.validate(
        request.bundlePath,
        request.quarantineRepository,
        request.proposal,
        evidence,
      );
    } catch {
      return { allowed: false, reason: BrokerFailure.ValidationFailed };
    }
  }
}
