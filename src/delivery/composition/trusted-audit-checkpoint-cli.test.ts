import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { runAuditCheckpoint } from "./trusted-audit-checkpoint-cli.js";

it("signs and verifies a checkpoint using operator key files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "air-checkpoint-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const log = join(dir, "audit.jsonl");
    const privatePath = join(dir, "private.pem");
    const publicPath = join(dir, "public.pem");
    const checkpointPath = join(dir, "checkpoint.json");
    await writeFile(log, "");
    await writeFile(
      privatePath,
      privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
    await writeFile(
      publicPath,
      publicKey.export({ type: "spki", format: "pem" }),
    );
    const checkpoint = await runAuditCheckpoint([
      "sign",
      "run-1",
      log,
      privatePath,
    ]);
    await writeFile(checkpointPath, checkpoint);
    assert.equal(
      await runAuditCheckpoint([
        "verify",
        "run-1",
        log,
        publicPath,
        checkpointPath,
      ]),
      "Audit checkpoint verified",
    );
    await assert.rejects(
      runAuditCheckpoint(["verify", "run-2", log, publicPath, checkpointPath]),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
