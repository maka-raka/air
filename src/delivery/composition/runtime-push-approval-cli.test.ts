import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  readPushApproveArgs,
  readPushReviewArgs,
} from "./runtime-push-approval-cli.js";

const Base = ["manifest.json", "c".repeat(40), "/private/roles", "12"];
const A = "a".repeat(40);
const B = "b".repeat(40);

describe("air push-review and push-approve arguments", () => {
  it("reads the managed form with an optional absolute export path", () => {
    // Act and Assert
    assert.equal(readPushReviewArgs(Base).issue, 12);
    assert.equal(readPushReviewArgs(Base).exportPath, undefined);
    assert.equal(
      readPushReviewArgs([...Base, "--export", "/tmp/held.bundle"]).exportPath,
      "/tmp/held.bundle",
    );
    assert.throws(() => readPushReviewArgs([...Base, "--export", "rel"]));
    assert.throws(() => readPushReviewArgs([...Base, "--export"]));
    assert.throws(() => readPushReviewArgs(Base.slice(0, 3)));
  });

  it("requires both full SHAs and the review confirmation", () => {
    // Act and Assert
    assert.deepEqual(
      readPushApproveArgs([...Base, A, B, "--confirm-reviewed"]),
      {
        path: "manifest.json",
        commit: "c".repeat(40),
        directory: "/private/roles",
        issue: 12,
        expectedHead: A,
        newHead: B,
      },
    );
    assert.throws(() => readPushApproveArgs([...Base, A, B]), /Usage/);
    assert.throws(
      () => readPushApproveArgs([...Base, A, A, "--confirm-reviewed"]),
      /Usage/,
    );
    assert.throws(
      () => readPushApproveArgs([...Base, A, "abc", "--confirm-reviewed"]),
      /Usage/,
    );
  });
});
