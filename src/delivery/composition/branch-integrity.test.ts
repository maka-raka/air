import assert from "node:assert/strict";
import { it } from "node:test";
import {
  readIntegrityConfig,
  composeIntegrityAdmission,
  composeIntegrityMonitor,
} from "./branch-integrity.js";
import { DeliveryMode } from "../domain/delivery-mode.js";
import { GitHubRestClient } from "../adapters/github/github-rest-client.js";
import {
  Ed25519RecordSigner,
  generateRecordKeys,
} from "../adapters/signature/record-signature.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("requires explicit lite settings; operator signs and consumers read the same checkpoint", async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "air-integrity-compose-")),
  );
  try {
    const baseline = "a".repeat(40);
    assert.equal(readIntegrityConfig({}, DeliveryMode.Standard), undefined);
    assert.throws(
      () => readIntegrityConfig({}, DeliveryMode.Lite),
      /TRUSTED_HEAD/,
    );
    const config = readIntegrityConfig(
      {
        AIR_LITE_TRUSTED_HEAD: baseline,
        AIR_LITE_INTEGRITY_FILE: join(dir, "head"),
      },
      DeliveryMode.Lite,
    )!;
    const client = new GitHubRestClient({
      owner: "example",
      repo: "air",
      token: "fixture",
      request: async (url) => ({
        ok: true,
        status: 200,
        json: async () =>
          url.endsWith("/main")
            ? {
                ref: "refs/heads/main",
                object: { sha: baseline, type: "commit" },
              }
            : { id: 123, default_branch: "main" },
      }),
    });
    const keys = generateRecordKeys();
    const signer = Ed25519RecordSigner.fromBase64(keys.privateKey);
    const admission = composeIntegrityAdmission(
      config,
      client,
      123,
      keys.publicKey,
    );
    await assert.rejects(admission.verify(), /No healthy/);
    await composeIntegrityMonitor(config, client, 123, [7], signer, {
      record: async () => {},
    }).verify();
    await admission.verify();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
