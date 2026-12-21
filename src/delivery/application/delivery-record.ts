import type {
  DeliveryTaskSize,
  DeliveryVerdict,
  Phase,
} from "../domain/state-machine.js";
import type { RecordEvidence, TrustPolicy } from "../domain/trust-policy.js";
import { AuditKind } from "./audit.js";
import type { AuditPort } from "./audit.js";

export const DeliveryRecordKind = {
  RunStart: "run-start",
  RunEnd: "run-end",
  Report: "report",
  Block: "block",
} as const;

export const RunOutcome = {
  Blocked: "blocked",
  Completed: "completed",
} as const;
export type RunOutcome = (typeof RunOutcome)[keyof typeof RunOutcome];

/** What the agent advises at intake (ADR-0013); a person decides. */
export const IntakeRecommendation = {
  Build: "build",
  /** Do not build: duplicate, out of scope, or not worth it. */
  Reject: "reject",
} as const;
export type IntakeRecommendation =
  (typeof IntakeRecommendation)[keyof typeof IntakeRecommendation];

/** The agent's estimate; it can only raise the model, never rights. */
export const DeliveryRisk = { Low: "low", High: "high" } as const;
export type DeliveryRisk = (typeof DeliveryRisk)[keyof typeof DeliveryRisk];

/**
 * A review lens the agent ran as a subagent in one run (ADR-0013): any
 * `air-review-<name>` the project installed, standard or its own.
 */
const REVIEW_LENS = /^[a-z][a-z0-9-]{0,31}$/;
export const MAX_REVIEW_LENSES = 32;

export function isReviewLens(value: unknown): value is string {
  return typeof value === "string" && REVIEW_LENS.test(value);
}

/** At most this many highlights per report: the gist, not the report. */
export const MAX_HIGHLIGHTS = 5;
export const MAX_HIGHLIGHT_LENGTH = 200;
/** One printable line; no markup that could break out of a list item. */
const HIGHLIGHT = /^[^\x00-\x1f\x7f]+$/;

export function isHighlight(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    value.length > 0 &&
    value.length <= MAX_HIGHLIGHT_LENGTH &&
    HIGHLIGHT.test(value)
  );
}

export function areHighlights(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_HIGHLIGHTS) return false;
  return value.length > 0 && value.every(isHighlight);
}

/**
 * What a review lens concluded: `changes` when it found a blocker or a
 * major issue, `pass` otherwise (each lens ends with `Verdict: …`).
 */
export const LensVerdict = { Pass: "pass", Changes: "changes" } as const;
export type LensVerdict = (typeof LensVerdict)[keyof typeof LensVerdict];
const LENS_VERDICTS: readonly unknown[] = Object.values(LensVerdict);

/** Verdicts by lens name; at most one per lens, for lenses that ran. */
export type LensVerdicts = Readonly<Record<string, LensVerdict>>;

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function areLensVerdicts(value: unknown): value is LensVerdicts {
  if (!plainObject(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_REVIEW_LENSES &&
    entries.every(
      ([lens, verdict]) =>
        isReviewLens(lens) && LENS_VERDICTS.includes(verdict),
    )
  );
}

/** Machine-readable phase facts. Prose belongs in the comment text. */
export type ReportFacts = Readonly<{
  taskSize?: (typeof DeliveryTaskSize)[keyof typeof DeliveryTaskSize];
  miniDesign?: boolean;
  verdict?: (typeof DeliveryVerdict)[keyof typeof DeliveryVerdict];
  pullRequest?: number;
  headSha?: string;
  artifact?: string;
  recommendation?: IntakeRecommendation;
  risk?: DeliveryRisk;
  lenses?: readonly string[];
  /** The report's `## Summary` bullets, for approvers and the console. */
  highlights?: readonly string[];
  /** Review: each lens's verdict this round (ADR-0013 §6). */
  lensVerdicts?: LensVerdicts;
}>;

export type DeliveryRecord =
  | Readonly<{
      kind: typeof DeliveryRecordKind.RunStart;
      runId: string;
      at: string;
    }>
  | Readonly<{
      kind: typeof DeliveryRecordKind.RunEnd;
      runId: string;
      at: string;
      outcome: RunOutcome;
    }>
  | Readonly<{
      kind: typeof DeliveryRecordKind.Report;
      phase: Phase;
      at: string;
      facts: ReportFacts;
    }>
  | Readonly<{ kind: typeof DeliveryRecordKind.Block; at: string }>;

export type RunStartRecord = Extract<
  DeliveryRecord,
  { kind: typeof DeliveryRecordKind.RunStart }
>;

export type ReportRecord = Extract<
  DeliveryRecord,
  { kind: typeof DeliveryRecordKind.Report }
>;

/**
 * Append-only records on an issue. `list` returns only records the trust
 * policy accepts, in chronological order: use `TrustedDeliveryRecords`.
 */
export interface DeliveryRecordPort {
  /**
   * `note`: the agent's own words (a report summary or a blocking question),
   * empty for run records. How a record reads to people is the store's job.
   */
  append(issue: number, record: DeliveryRecord, note: string): Promise<void>;
  list(issue: number): Promise<readonly DeliveryRecord[]>;
}

/** A stored record and the facts that decide whether it counts. */
export type RecordCandidate = Readonly<{
  record: DeliveryRecord;
  evidence: RecordEvidence;
}>;

/**
 * Raw record storage (a policy information point). Returns every
 * well-formed record, from anyone, with its evidence; decides nothing.
 */
export interface DeliveryRecordSource {
  append(issue: number, record: DeliveryRecord, note: string): Promise<void>;
  candidates(issue: number): Promise<readonly RecordCandidate[]>;
}

/**
 * Zero trust (ADR-0010): enforces `TrustPolicy.record` on every read, so no
 * use case can see a record the policy has not accepted.
 */
export class TrustedDeliveryRecords implements DeliveryRecordPort {
  constructor(
    private readonly source: DeliveryRecordSource,
    private readonly trust: TrustPolicy,
    private readonly audit: AuditPort,
  ) {}

  append(issue: number, record: DeliveryRecord, note: string): Promise<void> {
    return this.source.append(issue, record, note);
  }

  /** Every record that does not count is audited, with the reason. */
  async list(issue: number): Promise<readonly DeliveryRecord[]> {
    const candidates = await this.source.candidates(issue);
    const accepted: DeliveryRecord[] = [];
    for (const { record, evidence } of candidates) {
      const decision = this.trust.record(evidence);
      if (decision.trusted) accepted.push(record);
      else
        await this.audit.record({
          kind: AuditKind.RecordDenied,
          issue,
          allowed: false,
          reason: decision.denial,
          actorId: evidence.authorId,
          details: { record: record.kind, at: record.at },
        });
    }
    return accepted;
  }
}

/** Pure queries over an issue's trusted record history. */
export class DeliveryRecordHistory {
  constructor(
    private readonly records: readonly DeliveryRecord[],
    private readonly now: Date,
    private readonly runTtlMs: number,
  ) {}

  /** The latest run start, if that run has neither ended nor expired. */
  activeRunStart(): RunStartRecord | null {
    const ended = new Set(
      this.records.flatMap((record) =>
        record.kind === DeliveryRecordKind.RunEnd ? [record.runId] : [],
      ),
    );
    const start = this.records
      .filter(
        (record): record is RunStartRecord =>
          record.kind === DeliveryRecordKind.RunStart,
      )
      .at(-1);
    if (!start || ended.has(start.runId)) return null;
    const age = this.now.getTime() - Date.parse(start.at);
    return age < this.runTtlMs ? start : null;
  }

  activeRunId(): string | null {
    return this.activeRunStart()?.runId ?? null;
  }

  activeRun(): boolean {
    return this.activeRunId() !== null;
  }

  /**
   * Reports of the phase recorded during the active run: in review, the
   * rounds so far. A new run, after a person unblocks, starts again at 0.
   */
  reportsThisRun(phase: Phase): number {
    const start = this.activeRunStart();
    if (!start) return 0;
    const since = Date.parse(start.at);
    return this.records.filter(
      (record) =>
        record.kind === DeliveryRecordKind.Report &&
        record.phase === phase &&
        Date.parse(record.at) >= since,
    ).length;
  }

  latestReport(phase: Phase): ReportRecord | null {
    return (
      this.records
        .filter(
          (record): record is ReportRecord =>
            record.kind === DeliveryRecordKind.Report && record.phase === phase,
        )
        .at(-1) ?? null
    );
  }
}
