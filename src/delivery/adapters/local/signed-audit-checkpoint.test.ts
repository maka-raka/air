import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { SignedAuditCheckpoints } from "./signed-audit-checkpoint.js";
import {
  HashChainedAuditLog,
  StreamAuditLines,
} from "./hash-chained-audit-log.js";
import { AuditKind } from "../../application/audit.js";

describe("signed audit checkpoints", () => {
  it("detects truncation, rewritten tails, wrong log and wrong key, but permits append", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const checkpoints = new SignedAuditCheckpoints();
    let text = "";
    const log = new HashChainedAuditLog(
      new StreamAuditLines((chunk) => (text += chunk)),
    );
    const event = {
      kind: AuditKind.Command,
      issue: 1,
      allowed: true,
      reason: "admitted",
    } as const;
    await log.record(event);
    const prefix = text;
    await log.record(event);
    const checkpoint = checkpoints.create("run-1", text, privateKey);
    checkpoints.verify("run-1", text, checkpoint, publicKey);
    assert.throws(
      () => checkpoints.verify("run-1", prefix, checkpoint, publicKey),
      /truncated/,
    );
    assert.throws(
      () =>
        checkpoints.verify(
          "run-1",
          text.replace(/admitted(?="\}\}\n$)/, "rewritten"),
          checkpoint,
          publicKey,
        ),
      /prefix changed/,
    );
    assert.throws(() =>
      checkpoints.verify("other", text, checkpoint, publicKey),
    );
    assert.throws(
      () =>
        checkpoints.verify(
          "run-1",
          text,
          checkpoint,
          generateKeyPairSync("ed25519").publicKey,
        ),
      /signature/,
    );
    await log.record(event);
    checkpoints.verify("run-1", text, checkpoint, publicKey);
  });
});
