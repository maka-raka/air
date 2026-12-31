import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { PushRequest } from "../github/trusted-push-broker.js";

/** What became of a held proposal, as `air push-review` reports it. */
export const HeldOutcome = {
  Held: "held",
  Published: "published",
  Stale: "stale",
  Expired: "expired",
  Refused: "refused",
  Uncertain: "uncertain",
} as const;
export type HeldOutcome = (typeof HeldOutcome)[keyof typeof HeldOutcome];

export const HoldResult = { Held: "held", Full: "full" } as const;
export type HoldResult = (typeof HoldResult)[keyof typeof HoldResult];

/** ADR-0019 §1: one per issue, eight in all, for a day. */
export const HeldLimits = {
  MaxHeld: 8,
  TtlMs: 24 * 60 * 60 * 1000,
} as const;
export type HeldLimits = Readonly<{ MaxHeld: number; TtlMs: number }>;

export type HeldProposal = Readonly<{
  proposal: PushRequest;
  bundlePath: string;
  heldAt: number;
}>;

/** One issue's entry as `air push-review` shows it, held or settled. */
export type HeldEntry = HeldProposal &
  Readonly<{
    held: boolean;
    outcome: HeldOutcome;
    settledAt: number;
    reviewPath: string;
  }>;

const Outcomes: ReadonlySet<string> = new Set(Object.values(HeldOutcome));

const HeldDirectory = "held";
const StagingPrefix = ".staging-";
const ProposalFile = "proposal.json";
const OutcomeFile = "outcome.json";
const BundleFile = "proposal.bundle";
const ReviewFile = "review.txt";
const TemporarySuffix = ".tmp";
const IssueName = /^[1-9][0-9]*$/;
const Sha = /^[a-f0-9]{40}$/;
const MaxRecordBytes = 4096;
const PrivateDirectory = 0o700;
const PrivateFile = 0o600;
const PermissionMask = 0o777;
const Missing = "ENOENT";
const Existing = "EEXIST";
const ProposalFields = "expectedHead,heldAt,issue,newHead,ref,repositoryId";

function sameTuple(a: PushRequest, b: PushRequest): boolean {
  if (a.repositoryId !== b.repositoryId || a.issue !== b.issue) return false;
  if (a.ref !== b.ref) return false;
  return a.expectedHead === b.expectedHead && a.newHead === b.newHead;
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * Broker-owned store of validated bundles that wait for an exact-commit
 * approval (ADR-0019 §1). It lives under the quarantine root, which the
 * agent never sees. A proposal is held while its bundle exists; settling
 * removes the bundle and keeps the tuple and outcome for review.
 */
export class HeldPushProposalStore {
  private readonly root: string;

  constructor(
    quarantineRoot: string,
    private readonly repositoryId: number,
    private readonly now: () => number = Date.now,
    private readonly limits: HeldLimits = HeldLimits,
  ) {
    if (!isAbsolute(quarantineRoot))
      throw new Error("Quarantine root must be absolute");
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
      throw new Error("Invalid repository ID");
    this.root = join(quarantineRoot, HeldDirectory);
  }

  /** Replaces this issue's held proposal; refuses a new issue when full. */
  async hold(
    bundlePath: string,
    proposal: PushRequest,
    review = "",
  ): Promise<HoldResult> {
    await this.prepare();
    const held = await this.pending();
    const others = held.filter(
      (item) => item.proposal.issue !== proposal.issue,
    );
    if (others.length >= this.limits.MaxHeld) return HoldResult.Full;
    const staging = await mkdtemp(join(this.root, StagingPrefix));
    try {
      const bundle = join(staging, BundleFile);
      await copyFile(bundlePath, bundle, constants.COPYFILE_EXCL);
      await chmod(bundle, PrivateFile);
      await writeFile(join(staging, ReviewFile), review, {
        flag: "wx",
        mode: PrivateFile,
      });
      const heldAt = this.now();
      await this.writeRecord(join(staging, ProposalFile), {
        ...this.tuple(proposal),
        heldAt,
      });
      await this.writeRecord(
        join(staging, OutcomeFile),
        this.outcome(proposal, HeldOutcome.Held),
      );
      const target = join(this.root, String(proposal.issue));
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
    return HoldResult.Held;
  }

  /** Proposals still waiting, oldest first. Unreadable entries never count. */
  async pending(): Promise<readonly HeldProposal[]> {
    const held: HeldProposal[] = [];
    for (const name of await this.issues()) {
      const item = await this.read(name);
      if (item) held.push(item);
    }
    return held.sort((a, b) => a.heldAt - b.heldAt);
  }

  /** The issue's entry with its latest outcome, or null if it has none. */
  async entry(issue: number): Promise<HeldEntry | null> {
    if (!Number.isSafeInteger(issue) || issue <= 0) return null;
    const directory = join(this.root, String(issue));
    try {
      await this.requirePrivateDirectory(this.root);
      const proposal = await this.proposal(directory, issue);
      if (!proposal) return null;
      const record = await this.readRecord(join(directory, OutcomeFile));
      const outcome = this.parseOutcome(record, proposal.proposal);
      if (!outcome) return null;
      return {
        ...proposal,
        ...outcome,
        held: await this.bundled(proposal.bundlePath),
        reviewPath: join(directory, ReviewFile),
      };
    } catch {
      return null;
    }
  }

  expired(item: HeldProposal): boolean {
    return this.now() - item.heldAt >= this.limits.TtlMs;
  }

  /** Ends the held proposal with exactly this tuple; any other is kept. */
  async settle(proposal: PushRequest, outcome: HeldOutcome): Promise<void> {
    const current = await this.read(String(proposal.issue));
    if (!current || !sameTuple(current.proposal, proposal)) return;
    const directory = join(this.root, String(proposal.issue));
    await rm(join(directory, BundleFile), { force: true });
    await this.writeRecord(
      join(directory, OutcomeFile),
      this.outcome(proposal, outcome),
    );
  }

  private async prepare(): Promise<void> {
    try {
      await mkdir(this.root, { mode: PrivateDirectory });
    } catch (error) {
      if (code(error) !== Existing) throw error;
    }
    await this.requirePrivateDirectory(this.root);
    // A hold interrupted between removal and rename leaves its staging.
    for (const name of await readdir(this.root))
      if (name.startsWith(StagingPrefix))
        await rm(join(this.root, name), { recursive: true, force: true });
  }

  private async issues(): Promise<readonly string[]> {
    try {
      await this.requirePrivateDirectory(this.root);
      return (await readdir(this.root)).filter((name) => IssueName.test(name));
    } catch (error) {
      if (code(error) === Missing) return [];
      throw error;
    }
  }

  private async read(name: string): Promise<HeldProposal | null> {
    try {
      const item = await this.proposal(join(this.root, name), Number(name));
      if (!item || !(await this.bundled(item.bundlePath))) return null;
      return item;
    } catch {
      return null;
    }
  }

  private async proposal(
    directory: string,
    issue: number,
  ): Promise<HeldProposal | null> {
    await this.requirePrivateDirectory(directory);
    const record = await this.readRecord(join(directory, ProposalFile));
    return this.parse(record, issue, join(directory, BundleFile));
  }

  private async bundled(path: string): Promise<boolean> {
    try {
      const bundle = await lstat(path);
      return bundle.isFile() && bundle.nlink === 1;
    } catch (error) {
      if (code(error) === Missing) return false;
      throw error;
    }
  }

  private parseOutcome(
    value: unknown,
    proposal: PushRequest,
  ): Readonly<{ outcome: HeldOutcome; settledAt: number }> | null {
    if (!value || typeof value !== "object") return null;
    const fields = value as Record<string, unknown>;
    if (typeof fields.outcome !== "string" || !Outcomes.has(fields.outcome))
      return null;
    if (typeof fields.at !== "number" || !Number.isSafeInteger(fields.at))
      return null;
    if (fields.newHead !== proposal.newHead) return null;
    if (fields.expectedHead !== proposal.expectedHead) return null;
    return { outcome: fields.outcome as HeldOutcome, settledAt: fields.at };
  }

  private parse(
    value: unknown,
    issue: number,
    bundlePath: string,
  ): HeldProposal | null {
    if (!value || typeof value !== "object") return null;
    if (Array.isArray(value)) return null;
    const fields = value as Record<string, unknown>;
    if (Object.keys(fields).sort().join(",") !== ProposalFields) return null;
    const { repositoryId, ref, expectedHead, newHead, heldAt } = fields;
    if (repositoryId !== this.repositoryId || fields.issue !== issue)
      return null;
    if (ref !== `refs/heads/air/issue-${issue}`) return null;
    if (typeof expectedHead !== "string" || !Sha.test(expectedHead))
      return null;
    if (typeof newHead !== "string" || !Sha.test(newHead)) return null;
    if (typeof heldAt !== "number" || !Number.isSafeInteger(heldAt))
      return null;
    const proposal = Object.freeze({
      repositoryId,
      issue,
      ref,
      expectedHead,
      newHead,
    });
    return Object.freeze({ proposal, bundlePath, heldAt });
  }

  private tuple(proposal: PushRequest): PushRequest {
    return {
      repositoryId: proposal.repositoryId,
      issue: proposal.issue,
      ref: proposal.ref,
      expectedHead: proposal.expectedHead,
      newHead: proposal.newHead,
    };
  }

  private outcome(proposal: PushRequest, outcome: HeldOutcome) {
    return { ...this.tuple(proposal), outcome, at: this.now() };
  }

  private async requirePrivateDirectory(path: string): Promise<void> {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error("Held entry is not a directory");
    if ((info.mode & PermissionMask) !== PrivateDirectory)
      throw new Error("Held entry is not private");
    if (process.getuid === undefined || process.getuid() !== info.uid)
      throw new Error("Held entry is not owned");
  }

  private async readRecord(path: string): Promise<unknown> {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MaxRecordBytes)
        throw new Error("Invalid held record");
      return JSON.parse(await handle.readFile("utf8")) as unknown;
    } finally {
      await handle.close();
    }
  }

  private async writeRecord(path: string, value: object): Promise<void> {
    const temporary = path + TemporarySuffix;
    await rm(temporary, { force: true });
    await writeFile(temporary, JSON.stringify(value), {
      flag: "wx",
      mode: PrivateFile,
    });
    await rename(temporary, path);
  }
}
