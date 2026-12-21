import { AuditKind, type AuditPort } from "./audit.js";

export type BranchCheckpoint = Readonly<{ revision: string; blocked: boolean }>;
export interface BranchCheckpointPort {
  load(): Promise<BranchCheckpoint | null>;
  save(value: BranchCheckpoint): Promise<void>;
}
export interface BranchHistoryPort {
  head(): Promise<string>;
  firstParent(revision: string): Promise<string | null>;
  approvedMerge(
    revision: string,
    approverIds: readonly number[],
  ): Promise<boolean>;
}

const Revision = /^[a-f0-9]{40}$/;
const MaxTransitions = 100;

/** Only approved merge transitions on the first-parent chain may advance the trusted head. */
export class DefaultBranchIntegrity {
  constructor(
    private readonly history: BranchHistoryPort,
    private readonly checkpoints: BranchCheckpointPort,
    private readonly initial: string,
    private readonly approverIds: readonly number[],
    private readonly audit: AuditPort,
  ) {
    if (!Revision.test(initial))
      throw new Error("Explicit trusted branch baseline required");
    if (approverIds.length !== 1)
      throw new Error("Lite integrity requires exactly one approver");
  }

  async verify(): Promise<void> {
    const stored = await this.checkpoints.load();
    const state = stored ?? { revision: this.initial, blocked: false };
    if (state.blocked)
      throw new Error(
        "Default branch integrity is latched; operator recovery required",
      );
    let head: string;
    let valid: boolean;
    try {
      head = await this.history.head();
      if (!Revision.test(head)) throw new Error("Invalid branch revision");
      valid = await this.approvedPath(head, state.revision);
      if (valid && (await this.history.head()) !== head)
        throw new Error("Default branch changed during verification");
    } catch (error) {
      await this.audit.record({
        kind: AuditKind.BranchIntegrity,
        issue: 0,
        allowed: false,
        reason: "integrity-unavailable-or-denied",
      });
      throw error;
    }
    if (!valid) return await this.latch(state, head);
    // Persist the verified head before any downstream operation. No implicit trust in a new head on restart.
    if (head !== state.revision)
      await this.audit.record({
        kind: AuditKind.BranchIntegrity,
        issue: 0,
        allowed: true,
        reason: "approved-advance",
        details: { previous: state.revision, head },
      });
    if (!stored || head !== state.revision)
      await this.checkpoints.save({ revision: head, blocked: false });
  }

  private async approvedPath(head: string, previous: string): Promise<boolean> {
    let current = head;
    const visited = new Set<string>();
    for (let index = 0; index <= MaxTransitions; index++) {
      if (current === previous) return true;
      if (index === MaxTransitions || visited.has(current)) return false;
      visited.add(current);
      if (!(await this.history.approvedMerge(current, this.approverIds)))
        return false;
      const parent = await this.history.firstParent(current);
      if (!parent || !Revision.test(parent)) return false;
      current = parent;
    }
    return false;
  }

  private async latch(state: BranchCheckpoint, head: string): Promise<never> {
    await this.checkpoints.save({ ...state, blocked: true });
    await this.audit.record({
      kind: AuditKind.BranchIntegrity,
      issue: 0,
      allowed: false,
      reason: "unapproved-history",
      details: { previous: state.revision, head },
    });
    throw new Error(
      "Default branch integrity violation; trusted operations blocked",
    );
  }
}

/** Read-only consumers never advance the checkpoint and deny absent, stale or blocked state. */
export class DefaultBranchAdmission {
  constructor(
    private readonly history: Pick<BranchHistoryPort, "head">,
    private readonly checkpoints: Pick<BranchCheckpointPort, "load">,
  ) {}
  async verify(): Promise<void> {
    const state = await this.checkpoints.load();
    if (!state || state.blocked)
      throw new Error("No healthy branch integrity checkpoint");
    if ((await this.history.head()) !== state.revision)
      throw new Error("Branch integrity checkpoint is stale");
    const latest = await this.checkpoints.load();
    if (!latest || latest.blocked)
      throw new Error("No healthy branch integrity checkpoint");
    if (latest.revision !== state.revision)
      throw new Error("Branch integrity checkpoint changed during admission");
  }
}
