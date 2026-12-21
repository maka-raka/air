import assert from "node:assert/strict";
import { sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { auditChainAnchor } from "./hash-chained-audit-log.js";

type Anchor = Readonly<{
  schemaVersion: 1;
  logId: string;
  entries: number;
  tailHash: string;
}>;
export type SignedAuditCheckpoint = Readonly<Anchor & { signature: string }>;

const VERSION = 1;
const KEY_TYPE = "ed25519";

function payload(logId: string, text: string, count?: number): Anchor {
  assert.match(logId, /^[A-Za-z0-9._:-]{1,128}$/);
  return { schemaVersion: VERSION, logId, ...auditChainAnchor(text, count) };
}

export class SignedAuditCheckpoints {
  create(logId: string, text: string, key: KeyObject): SignedAuditCheckpoint {
    assert.equal(key.asymmetricKeyType, KEY_TYPE);
    const anchor = payload(logId, text);
    return {
      ...anchor,
      signature: sign(null, Buffer.from(JSON.stringify(anchor)), key).toString(
        "base64",
      ),
    };
  }

  verify(
    logId: string,
    text: string,
    checkpoint: SignedAuditCheckpoint,
    key: KeyObject,
  ): void {
    assert.equal(key.asymmetricKeyType, KEY_TYPE);
    assert.equal(checkpoint.schemaVersion, VERSION);
    assert.equal(checkpoint.logId, logId);
    assert.ok(Number.isSafeInteger(checkpoint.entries));
    const anchor = payload(logId, text, checkpoint.entries);
    assert.equal(anchor.tailHash, checkpoint.tailHash, "Audit prefix changed");
    const signature = Buffer.from(checkpoint.signature, "base64");
    assert.equal(signature.length, 64);
    assert.equal(signature.toString("base64"), checkpoint.signature);
    assert.ok(
      verify(null, Buffer.from(JSON.stringify(anchor)), key, signature),
      "Invalid audit checkpoint signature",
    );
  }
}
