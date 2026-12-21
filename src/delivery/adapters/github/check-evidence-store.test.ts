import assert from "node:assert/strict";
import { it } from "node:test";
import { GitHubCheckEvidenceStore } from "./check-evidence-store.js";
import type { IssueComment } from "./issue-comment-http-adapter.js";
import {
  Ed25519RecordSigner,
  generateRecordKeys,
} from "../signature/record-signature.js";

it("requires exact operator evidence and rejects replay, alteration and failure", async () => {
  const signer = Ed25519RecordSigner.fromBase64(
    generateRecordKeys().privateKey,
  );
  const comments: IssueComment[] = [];
  const storage = {
    list: async () => comments,
    post: async (issue: number, body: string) => {
      comments.push({
        issue,
        body,
        id: 1,
        authorId: 9,
        authorLogin: "operator",
        authorIsBot: false,
        pullRequest: false,
        edited: false,
        updatedAt: new Date().toISOString(),
      });
    },
  };
  const options = {
    repositoryId: 42,
    operatorId: 9,
    verifier: signer.verifier,
  };
  const writer = new GitHubCheckEvidenceStore(storage, {
    ...options,
    signer,
    command: "npm test",
  });
  const reader = new GitHubCheckEvidenceStore(storage, options);
  const sha = "a".repeat(40);
  const descriptor = await writer.publish(12, 57, sha, {
    passed: true,
    exitCode: 0,
    durationMs: 1,
    logPath: "fixture",
  });
  assert.equal(await reader.passes(12, 57, sha, descriptor), true);
  assert.equal(await reader.passes(13, 57, sha, descriptor), false);
  assert.equal(await reader.passes(12, 58, sha, descriptor), false);
  assert.equal(await reader.passes(12, 57, "b".repeat(40), descriptor), false);
  assert.equal(await reader.passes(12, 57, sha, "success"), false);
  assert.equal(
    await new GitHubCheckEvidenceStore(storage, {
      ...options,
      repositoryId: 43,
    }).passes(12, 57, sha, descriptor),
    false,
  );
  const original = comments[0]!;
  comments[0] = { ...original, edited: true };
  assert.equal(await reader.passes(12, 57, sha, descriptor), false);
  comments[0] = { ...original, authorId: 77 };
  assert.equal(await reader.passes(12, 57, sha, descriptor), false);
  comments[0] = {
    ...original,
    body: original.body.replace(sha, "b".repeat(40)),
  };
  assert.equal(await reader.passes(12, 57, sha, descriptor), false);
  const failure = await writer.publish(12, 57, sha, {
    passed: false,
    exitCode: 1,
    durationMs: 1,
    logPath: "fixture",
  });
  assert.equal(await reader.passes(12, 57, sha, failure), false);
});
