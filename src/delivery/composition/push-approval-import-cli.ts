#!/usr/bin/env node
import {
  SignedPushApprovalStore,
  type ApprovalEnvelope,
} from "../adapters/local/signed-push-approval-store.js";
import { Ed25519RecordVerifier } from "../adapters/signature/record-signature.js";
import { isEntryPoint, required, type Env } from "./config.js";

const PositiveId = /^[1-9][0-9]*$/;
const MaxEnvelopeBytes = 4096;
const EnvelopeFields = "encoded,signature";

/** The envelope's exact shape; anything else is refused. */
export function readEnvelope(bytes: Buffer): ApprovalEnvelope {
  if (bytes.length === 0 || bytes.length > MaxEnvelopeBytes)
    throw new Error("Invalid approval envelope");
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!value || typeof value !== "object") throw new Error("Invalid approval");
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== EnvelopeFields)
    throw new Error("Invalid approval envelope");
  const { encoded, signature } = fields;
  if (typeof encoded !== "string" || typeof signature !== "string")
    throw new Error("Invalid approval envelope");
  return { encoded, signature };
}

/**
 * The one-shot `push-approval` service (ADR-0019 §3): no network, no
 * secret, only the approvals volume. It verifies a host-signed approval
 * with the public key and stores it for the push broker.
 */
export async function importPushApproval(env: Env, input: Buffer) {
  const repositoryId = Number(required(env, "AIR_PUSH_REPOSITORY_ID"));
  if (!PositiveId.test(String(repositoryId)))
    throw new Error("Invalid AIR_PUSH_REPOSITORY_ID");
  const store = new SignedPushApprovalStore({
    directory: required(env, "AIR_PUSH_APPROVAL_DIR"),
    repositoryId,
    verifier: Ed25519RecordVerifier.fromBase64(
      required(env, "AIR_PUSH_APPROVER_PUBLIC_KEY"),
      "AIR_PUSH_APPROVER_PUBLIC_KEY",
    ),
  });
  return store.import(readEnvelope(input));
}

async function stdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += (chunk as Buffer).length;
    if (bytes > MaxEnvelopeBytes) throw new Error("Invalid approval envelope");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function main(): Promise<void> {
  const request = await importPushApproval(process.env, await stdin());
  console.log(`imported #${request.issue} ${request.newHead}`);
}

if (isEntryPoint(import.meta.url))
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Import refused");
    process.exitCode = 1;
  });
