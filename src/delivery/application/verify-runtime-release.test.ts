import assert from "node:assert/strict";
import { test } from "node:test";
import { VerifyRuntimeRelease } from "./verify-runtime-release.js";
import type { RuntimeEvidence } from "./verify-runtime-release.js";

const commit = "a".repeat(40);
const names = {
  runtime: "registry.invalid/runtime",
  agent: "registry.invalid/agent",
};
const manifest = {
  schemaVersion: 1,
  release: "v1.2.3",
  commit,
  platforms: ["linux/amd64", "linux/arm64"],
  images: {
    runtime: `${names.runtime}@sha256:${"b".repeat(64)}`,
    agent: `${names.agent}@sha256:${"c".repeat(64)}`,
  },
};

class Evidence implements RuntimeEvidence {
  readonly calls: string[] = [];
  constructor(
    private readonly raw: string,
    private readonly reject = "",
  ) {}
  async readVerifiedManifest(path: string, sha: string): Promise<string> {
    this.calls.push(`${path}:${sha}`);
    if (this.reject === "manifest") throw new Error("unverified manifest");
    return this.raw;
  }
  async verifyImage(image: string, sha: string): Promise<void> {
    this.calls.push(`${image}:${sha}`);
    if (image === this.reject) throw new Error("unverified image");
  }
}

test("verifies both pinned images after matching the approved release", async () => {
  const evidence = new Evidence(JSON.stringify(manifest));
  const result = await new VerifyRuntimeRelease(evidence, names).run(
    "manifest",
    "1.2.3",
    commit,
  );
  assert.deepEqual(result, {
    release: manifest.release,
    commit,
    ...manifest.images,
  });
  assert.deepEqual(evidence.calls, [
    `manifest:${commit}`,
    `${manifest.images.runtime}:${commit}`,
    `${manifest.images.agent}:${commit}`,
  ]);
});

test("rejects malformed or mismatched manifests before any image verification", async () => {
  const cases = [
    "{",
    JSON.stringify({ ...manifest, schemaVersion: 2 }),
    JSON.stringify({ ...manifest, release: "v1.2.4" }),
    JSON.stringify({ ...manifest, commit: "d".repeat(40) }),
    JSON.stringify({ ...manifest, platforms: ["linux/amd64"] }),
    JSON.stringify({
      ...manifest,
      images: { ...manifest.images, agent: "registry.invalid/agent:latest" },
    }),
    JSON.stringify({
      ...manifest,
      images: {
        ...manifest.images,
        agent: `other.invalid/agent@sha256:${"c".repeat(64)}`,
      },
    }),
  ];
  for (const raw of cases) {
    const evidence = new Evidence(raw);
    await assert.rejects(
      new VerifyRuntimeRelease(evidence, names).run(
        "manifest",
        "1.2.3",
        commit,
      ),
    );
    assert.equal(evidence.calls.length, 1);
  }
});

test("refuses invalid approved SHA and missing attestations", async () => {
  const evidence = new Evidence(JSON.stringify(manifest));
  await assert.rejects(
    new VerifyRuntimeRelease(evidence, names).run("manifest", "1.2.3", "main"),
  );
  assert.deepEqual(evidence.calls, []);
  for (const failure of [
    "manifest",
    manifest.images.runtime,
    manifest.images.agent,
  ]) {
    const failing = new Evidence(JSON.stringify(manifest), failure);
    await assert.rejects(
      new VerifyRuntimeRelease(failing, names).run("manifest", "1.2.3", commit),
    );
  }
});
