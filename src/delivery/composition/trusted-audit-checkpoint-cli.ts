#!/usr/bin/env node
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SignedAuditCheckpoints } from "../adapters/local/signed-audit-checkpoint.js";
import type { SignedAuditCheckpoint } from "../adapters/local/signed-audit-checkpoint.js";
import { isEntryPoint } from "./config.js";

const Mode = { Sign: "sign", Verify: "verify" } as const;
const Usage =
  "Usage: trusted-audit-checkpoint sign <log-id> <log-file> <private-key-file> | verify <log-id> <log-file> <public-key-file> <checkpoint-file>";

export async function runAuditCheckpoint(
  argv: readonly string[],
): Promise<string> {
  const [mode, logId, logFile, keyFile, checkpointFile] = argv;
  if (!logId || !logFile) throw new Error(Usage);
  if (!keyFile || argv.length > 5) throw new Error(Usage);
  const checkpoints = new SignedAuditCheckpoints();
  const text = await readFile(logFile, "utf8");
  const key = await readFile(keyFile);
  if (mode === Mode.Sign && argv.length === 4)
    return JSON.stringify(
      checkpoints.create(logId, text, createPrivateKey(key)),
    );
  if (mode !== Mode.Verify || !checkpointFile) throw new Error(Usage);
  const checkpoint = JSON.parse(
    await readFile(checkpointFile, "utf8"),
  ) as SignedAuditCheckpoint;
  checkpoints.verify(logId, text, checkpoint, createPublicKey(key));
  return "Audit checkpoint verified";
}

if (isEntryPoint(import.meta.url))
  runAuditCheckpoint(process.argv.slice(2))
    .then(console.log)
    .catch(() => {
      console.error("Audit checkpoint operation failed");
      process.exitCode = 1;
    });
