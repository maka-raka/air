import {
  PushAuthorizationPolicy,
  type PushEvidence,
  type PushProposal,
} from "../github/push-authorization-policy.js";
import type {
  QuarantineSession,
  QuarantineSessionFactory,
} from "./git-quarantine-session-factory.js";
import type { QuarantinedPushPublicationPort } from "./quarantined-git-publisher.js";
import type { QuarantineReviewPort } from "./quarantined-review-renderer.js";
import {
  TrustedPushValidationPipeline,
  type TrustedValidationDecision,
} from "./trusted-push-validation-pipeline.js";

export const BrokerFailure = {
  EvidenceUnavailable: "evidence-unavailable",
  QuarantineUnavailable: "quarantine-unavailable",
  QuarantineCleanupFailed: "quarantine-cleanup-failed",
  ValidationFailed: "validation-failed",
  PublicationFailed: "publication-failed",
} as const;

export type BrokerFailure = (typeof BrokerFailure)[keyof typeof BrokerFailure];

export type BrokerDecision =
  | TrustedValidationDecision
  | Readonly<{ allowed: false; reason: BrokerFailure }>;

/** A held proposal's validation, with what the operator reviews. */
export type HoldDecision =
  | Readonly<{ allowed: true; review: string }>
  | Exclude<BrokerDecision, Readonly<{ allowed: true }>>;

export type TrustedPushRequest = Readonly<{
  bundlePath: string;
  proposal: PushProposal;
}>;

/**
 * This port must be implemented only by a trusted, independently
 * authenticated environment. Never construct evidence from agent input.
 */
export abstract class TrustedPushEvidenceProvider {
  abstract load(proposal: PushProposal): Promise<PushEvidence | null>;

  /**
   * Remote evidence for validating a proposal that waits for an approval
   * (ADR-0019 §1). It stands in for the approval only during validation;
   * publication always loads approved evidence again. None by default.
   */
  async candidate(proposal: PushProposal): Promise<PushEvidence | null> {
    void proposal;
    return null;
  }
}

type EvidenceLoader = (proposal: PushProposal) => Promise<PushEvidence | null>;

/**
 * Trusted-only broker. Every operation owns one disposable quarantine.
 * Publication uses the exact validated proposal and same private snapshot.
 */
export class TrustedPushBroker {
  constructor(
    private readonly evidenceProvider: TrustedPushEvidenceProvider,
    private readonly sessions: QuarantineSessionFactory,
    private readonly validation = new TrustedPushValidationPipeline(),
    private readonly publisher?: QuarantinedPushPublicationPort,
    private readonly reviewer?: QuarantineReviewPort,
  ) {}

  async publish(request: TrustedPushRequest): Promise<BrokerDecision> {
    if (!this.publisher)
      return { allowed: false, reason: BrokerFailure.PublicationFailed };
    return this.run(request, this.approved, (session, proposal) =>
      this.publishValidated(session, proposal),
    );
  }

  async evaluate(request: TrustedPushRequest): Promise<BrokerDecision> {
    return this.run(request, this.approved, async () => ({ allowed: true }));
  }

  /**
   * Validates a proposal that has no approval yet and renders its review
   * from the same quarantine. Never publishes.
   */
  async hold(request: TrustedPushRequest): Promise<HoldDecision> {
    let review = "";
    const decision = await this.run(
      request,
      this.candidate,
      async (session, proposal) => {
        review =
          (await this.reviewer?.render(
            session.repository,
            proposal.expectedHead,
            proposal.newHead,
          )) ?? "";
        return { allowed: true };
      },
    );
    if (!decision.allowed) return decision;
    return { allowed: true, review };
  }

  private readonly approved: EvidenceLoader = (proposal) =>
    this.loadEvidence(proposal);

  private readonly candidate: EvidenceLoader = async (proposal) => {
    try {
      return await this.evidenceProvider.candidate(proposal);
    } catch {
      return null;
    }
  };

  private async run(
    input: TrustedPushRequest,
    load: EvidenceLoader,
    validated: (
      session: QuarantineSession,
      proposal: PushProposal,
    ) => Promise<BrokerDecision>,
  ): Promise<BrokerDecision> {
    const request = this.snapshot(input);
    const evidence = await load(request.proposal);
    if (!evidence)
      return { allowed: false, reason: BrokerFailure.EvidenceUnavailable };
    const authorized = new PushAuthorizationPolicy().authorize(
      request.proposal,
      evidence,
    );
    if (!authorized.allowed) return authorized;
    let session: QuarantineSession;
    try {
      session = await this.sessions.open(request.bundlePath, request.proposal);
    } catch {
      return { allowed: false, reason: BrokerFailure.QuarantineUnavailable };
    }
    let decision: BrokerDecision;
    try {
      const result = await this.validation.validate(
        session.bundlePath,
        session.repository,
        request.proposal,
        evidence,
      );
      decision = await this.finish(
        result,
        session,
        request.proposal,
        validated,
      );
    } catch {
      decision = { allowed: false, reason: BrokerFailure.ValidationFailed };
    } finally {
      try {
        await session.dispose();
      } catch {
        // Publication may already have happened: reconcile remote state.
        decision = {
          allowed: false,
          reason: BrokerFailure.QuarantineCleanupFailed,
        };
      }
    }
    return decision;
  }

  private async finish(
    result: TrustedValidationDecision,
    session: QuarantineSession,
    proposal: PushProposal,
    validated: (
      session: QuarantineSession,
      proposal: PushProposal,
    ) => Promise<BrokerDecision>,
  ): Promise<BrokerDecision> {
    if (!result.allowed) return result;
    return validated(session, proposal);
  }

  private async publishValidated(
    session: QuarantineSession,
    proposal: PushProposal,
  ): Promise<BrokerDecision> {
    const fresh = await this.loadEvidence(proposal);
    if (!fresh)
      return { allowed: false, reason: BrokerFailure.EvidenceUnavailable };
    const authorized = new PushAuthorizationPolicy().authorize(proposal, fresh);
    if (!authorized.allowed) return authorized;
    try {
      const published = await this.publisher?.publish(
        session.repository,
        proposal,
      );
      if (!published)
        return { allowed: false, reason: BrokerFailure.PublicationFailed };
      return { allowed: true };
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
    return Object.freeze({ bundlePath: request.bundlePath, proposal });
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
}
