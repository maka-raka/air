import assert from "node:assert/strict";
import {
  mkdtemp,
  realpath,
  rm,
  readFile,
  writeFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  generateRecordKeys,
  Ed25519RecordSigner,
} from "../signature/record-signature.js";
import { SignedBranchCheckpoint } from "./signed-branch-checkpoint.js";

it("persists signed state, refuses tampering, wrong repository/baseline and symbolic files", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "air-integrity-")));
  try {
    const file = join(dir, "checkpoint");
    const signer = Ed25519RecordSigner.fromBase64(
      generateRecordKeys().privateKey,
    );
    const options = {
      file,
      repositoryId: 123,
      baseline: "a".repeat(40),
      verifier: signer.verifier,
    };
    const writer = new SignedBranchCheckpoint({ ...options, signer });
    const reader = new SignedBranchCheckpoint(options);
    assert.equal(await reader.load(), null);
    await writer.save({ revision: "b".repeat(40), blocked: true });
    assert.deepEqual(await reader.load(), {
      revision: "b".repeat(40),
      blocked: true,
    });
    await assert.rejects(
      reader.save({ revision: "a".repeat(40), blocked: false }),
      /Only operator/,
    );
    await assert.rejects(
      new SignedBranchCheckpoint({ ...options, repositoryId: 456 }).load(),
      /signature/,
    );
    await assert.rejects(
      new SignedBranchCheckpoint({
        ...options,
        baseline: "c".repeat(40),
      }).load(),
      /baseline/,
    );
    const envelope = JSON.parse(await readFile(file, "utf8"));
    envelope.encoded = envelope.encoded.replace("true", "false");
    await writeFile(file, JSON.stringify(envelope));
    await assert.rejects(reader.load(), /signature/);
    await rm(file);
    await symlink(join(dir, "other"), file);
    await assert.rejects(reader.load());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
