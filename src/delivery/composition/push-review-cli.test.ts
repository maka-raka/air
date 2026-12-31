import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  HeldOutcome,
  HeldPushProposalStore,
} from "../adapters/local/held-push-proposal-store.js";
import {
  escapeControl,
  readReviewArgs,
  ReviewMode,
  runPushReview,
} from "./push-review-cli.js";

const Proposal = {
  repositoryId: 42,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
};

async function withHeld(
  run: (
    env: Record<string, string>,
    store: HeldPushProposalStore,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "air-review-"));
  try {
    const quarantine = join(root, "quarantine");
    await mkdir(quarantine, { mode: 0o700 });
    const bundle = join(root, "ingress.bundle");
    await writeFile(bundle, "bundle-bytes", { mode: 0o600 });
    const store = new HeldPushProposalStore(quarantine, 42);
    await store.hold(bundle, Proposal, "== Patch ==\n+evil\u001b[2J\r\n");
    await run(
      { AIR_PUSH_REVIEW_ROOT: quarantine, AIR_PUSH_REPOSITORY_ID: "42" },
      store,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("push-review-cli", () => {
  it("escapes every control character but newline and tab", () => {
    // Act
    const text = escapeControl("a\tb\nc\u001b[31m\r\u0007\u009b\u007f");

    // Assert
    assert.equal(text, "a\tb\nc\\x1b[31m\\x0d\\x07\\x9b\\x7f");
  });

  it("reads only an issue and one mode", () => {
    // Act and Assert
    assert.deepEqual(readReviewArgs(["12"]), {
      issue: 12,
      mode: ReviewMode.Text,
    });
    assert.deepEqual(readReviewArgs(["12", "--json"]), {
      issue: 12,
      mode: ReviewMode.Json,
    });
    assert.throws(() => readReviewArgs(["0"]), /Usage/);
    assert.throws(() => readReviewArgs(["12", "--all"]), /Usage/);
  });

  it("prints the held tuple and the escaped, labelled review", async () =>
    withHeld(async (env) => {
      // Act
      const text = (await runPushReview(["12"], env)).toString("utf8");

      // Assert
      assert.match(text, /^AIR held push for issue #12: held$/m);
      assert.match(text, new RegExp(`^New head: +${"b".repeat(40)}$`, "m"));
      assert.match(text, /UNTRUSTED/);
      assert.match(text, /\+evil\\x1b\[2J\\x0d/);
      assert.ok(!text.includes("\u001b"));
    }));

  it("reports state as JSON and exports the bundle only while held", async () =>
    withHeld(async (env, store) => {
      // Act
      const json = JSON.parse(
        (await runPushReview(["12", "--json"], env)).toString("utf8"),
      );
      const bundle = await runPushReview(["12", "--bundle"], env);
      await store.settle(Proposal, HeldOutcome.Published);
      const settled = JSON.parse(
        (await runPushReview(["12", "--json"], env)).toString("utf8"),
      );

      // Assert
      assert.equal(json.held, true);
      assert.equal(json.newHead, Proposal.newHead);
      assert.equal(bundle.toString(), "bundle-bytes");
      assert.equal(settled.held, false);
      assert.equal(settled.outcome, HeldOutcome.Published);
      await assert.rejects(
        runPushReview(["12", "--bundle"], env),
        /no longer held/,
      );
      await assert.rejects(runPushReview(["13"], env), /Nothing held/);
    }));
});
