import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RuntimeAttestation } from "./runtime-attestation.js";

const commit = "a".repeat(40);

test("attests a private snapshot and binds signer, source and host", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-test-"));
  try {
    const manifest = join(root, "input.json");
    await writeFile(manifest, "original");
    const verifier = new RuntimeAttestation(async (args) => {
      assert.equal(await readFile(args[2], "utf8"), "original");
      assert.deepEqual(args.slice(3), [
        "--repo",
        "maka-raka/air",
        "--signer-workflow",
        "maka-raka/air/.github/workflows/docker-distribution.yml",
        "--source-ref",
        "refs/heads/main",
        "--source-digest",
        commit,
        "--deny-self-hosted-runners",
        "--hostname",
        "github.com",
      ]);
      await writeFile(manifest, "modified");
    });
    assert.equal(
      await verifier.readVerifiedManifest(manifest, commit),
      "original",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects symlink and oversized manifests; suppresses raw subprocess failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-test-"));
  try {
    const large = join(root, "large");
    const link = join(root, "link");
    await writeFile(large, Buffer.alloc(17 * 1024));
    await symlink(large, link);
    let calls = 0;
    const verifier = new RuntimeAttestation(async () => {
      calls++;
      throw new Error("private output");
    });
    await assert.rejects(verifier.readVerifiedManifest(link, commit));
    await assert.rejects(verifier.readVerifiedManifest(large, commit));
    assert.equal(calls, 0);
    await assert.rejects(
      verifier.verifyImage("registry.invalid/image", commit),
      /Release attestation verification failed/,
    );
    assert.equal(calls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
