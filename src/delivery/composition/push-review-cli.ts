#!/usr/bin/env node
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { HeldPushProposalStore } from "../adapters/local/held-push-proposal-store.js";
import { MaxReviewBytes } from "../adapters/local/quarantined-review-renderer.js";
import { isEntryPoint, required, type Env } from "./config.js";

/** What the one-shot `push-review` service prints (ADR-0019 §3). */
export const ReviewMode = {
  Text: "text",
  Json: "--json",
  Bundle: "--bundle",
} as const;
export type ReviewMode = (typeof ReviewMode)[keyof typeof ReviewMode];

const PositiveId = /^[1-9][0-9]*$/;
const Usage = "Usage: push-review-cli <issue> [--json|--bundle]";
const Modes: ReadonlySet<string> = new Set([
  ReviewMode.Json,
  ReviewMode.Bundle,
]);
const MaxBundleBytes = 32 * 1024 * 1024;
const Newline = 0x0a;
const Tab = 0x09;
const Delete = 0x7f;
const Space = 0x20;
const C1 = { First: 0x80, Last: 0x9f } as const;

function control(code: number): boolean {
  if (code === Newline || code === Tab) return false;
  if (code < Space || code === Delete) return true;
  return code >= C1.First && code <= C1.Last;
}

function id(value: string | undefined): number {
  if (!value || !PositiveId.test(value)) throw new Error(Usage);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(Usage);
  return parsed;
}

export function readReviewArgs(argv: readonly string[]) {
  const [issue, flag, ...rest] = argv;
  if (rest.length !== 0) throw new Error(Usage);
  if (flag !== undefined && !Modes.has(flag)) throw new Error(Usage);
  return { issue: id(issue), mode: (flag ?? ReviewMode.Text) as ReviewMode };
}

/** Agent-authored text reaches the operator's terminal with every control
 * character but newline and tab shown as an escape, never interpreted. */
export function escapeControl(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += control(code) ? escaped(code) : char;
  }
  return out;
}

function escaped(code: number): string {
  return "\\x" + code.toString(16).padStart(2, "0");
}

async function readBounded(path: string, limit: number): Promise<Buffer> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit)
      throw new Error("Held file invalid");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function heldBundle(
  entry: Readonly<{ held: boolean; bundlePath: string }>,
  issue: number,
): Promise<Buffer> {
  if (!entry.held) throw new Error(`Issue #${issue} is no longer held`);
  return readBounded(entry.bundlePath, MaxBundleBytes);
}

/** Reads the held entry the broker wrote; holds no credential. */
export async function runPushReview(
  argv: readonly string[],
  env: Env,
): Promise<Buffer> {
  const { issue, mode } = readReviewArgs(argv);
  const store = new HeldPushProposalStore(
    required(env, "AIR_PUSH_REVIEW_ROOT"),
    id(required(env, "AIR_PUSH_REPOSITORY_ID")),
  );
  const entry = await store.entry(issue);
  if (!entry) throw new Error(`Nothing held for issue #${issue}`);
  const { proposal } = entry;
  if (mode === ReviewMode.Json)
    return Buffer.from(
      JSON.stringify({
        issue,
        expectedHead: proposal.expectedHead,
        newHead: proposal.newHead,
        heldAt: entry.heldAt,
        held: entry.held,
        outcome: entry.outcome,
        settledAt: entry.settledAt,
      }) + "\n",
    );
  if (mode === ReviewMode.Bundle) return heldBundle(entry, issue);
  const review = await readBounded(entry.reviewPath, MaxReviewBytes + 1024);
  return Buffer.from(
    [
      `AIR held push for issue #${issue}: ${entry.outcome}`,
      `Held since: ${new Date(entry.heldAt).toISOString()}`,
      `Expected head: ${proposal.expectedHead}`,
      `New head:      ${proposal.newHead}`,
      "",
      "UNTRUSTED: everything below was written by the agent.",
      "",
      escapeControl(review.toString("utf8")),
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  process.stdout.write(await runPushReview(process.argv.slice(2), process.env));
}

if (isEntryPoint(import.meta.url))
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Review failed");
    process.exitCode = 1;
  });
