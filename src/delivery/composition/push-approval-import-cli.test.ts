import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SignedPushApprovalStore } from "../adapters/local/signed-push-approval-store.js";
import {
  Ed25519RecordSigner,
  generateRecordKeys,
} from "../adapters/signature/record-signature.js";
import {
  importPushApproval,
  readEnvelope,
} from "./push-approval-import-cli.js";

const Proposal = {
  repositoryId: 42,
  issue: 12,
  ref: "refs/heads/air/issue-12",
  expectedHead: "a".repeat(40),
  newHead: "b".repeat(40),
};

describe("push-approval-import-cli", () => {
  it("accepts only the exact envelope shape", () => {
    // Act and Assert
    assert.deepEqual(
      readEnvelope(Buffer.from('{"encoded":"e","signature":"s"}')),
      { encoded: "e", signature: "s" },
    );
    assert.throws(() => readEnvelope(Buffer.from('{"encoded":"e"}')));
    assert.throws(() =>
      readEnvelope(Buffer.from('{"encoded":"e","signature":"s","x":1}')),
    );
    assert.throws(() => readEnvelope(Buffer.alloc(0)));
    assert.throws(() => readEnvelope(Buffer.alloc(5000, 0x20)));
  });

  it("stores a host-signed approval with the public key only", async () => {
    // Arrange
    const directory = await mkdtemp(join(tmpdir(), "air-approval-import-"));
    const keys = generateRecordKeys();
    const signer = Ed25519RecordSigner.fromBase64(keys.privateKey);
    const envelope = new SignedPushApprovalStore({
      directory,
      repositoryId: 42,
      signer,
      verifier: signer.verifier,
    }).sign(Proposal, Date.now() + 60_000);
    const env = {
      AIR_PUSH_REPOSITORY_ID: "42",
      AIR_PUSH_APPROVAL_DIR: directory,
      AIR_PUSH_APPROVER_PUBLIC_KEY: keys.publicKey,
    };
    try {
      // Act
      const imported = await importPushApproval(
        env,
        Buffer.from(JSON.stringify(envelope)),
      );
      const other = generateRecordKeys().publicKey;

      // Assert
      assert.deepEqual(imported, Proposal);
      assert.equal((await readdir(directory)).length, 1);
      await assert.rejects(
        importPushApproval(
          { ...env, AIR_PUSH_APPROVER_PUBLIC_KEY: other },
          Buffer.from(JSON.stringify(envelope)),
        ),
        /signature/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
