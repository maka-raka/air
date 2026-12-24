export type RuntimeRelease = Readonly<{
  release: string;
  commit: string;
  runtime: string;
  agent: string;
}>;

export interface RuntimeEvidence {
  readVerifiedManifest(path: string, commit: string): Promise<string>;
  verifyImage(image: string, commit: string): Promise<void>;
}

type ImageNames = Readonly<{ runtime: string; agent: string }>;
const ReleaseTag = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const Commit = /^[0-9a-f]{40}$/;
const Digest = /^sha256:[0-9a-f]{64}$/;
const Platforms = ["linux/amd64", "linux/arm64"] as const;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null)
    throw new Error("Invalid runtime manifest object");
  if (Array.isArray(value)) throw new Error("Invalid runtime manifest object");
  return value as Record<string, unknown>;
}

function image(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error("Missing image reference");
  const prefix = `${name}@`;
  if (!value.startsWith(prefix) || !Digest.test(value.slice(prefix.length)))
    throw new Error(
      "Image must use the approved registry and immutable digest",
    );
  return value;
}

/** Validates trusted evidence before returning any runnable image reference. */
export class VerifyRuntimeRelease {
  constructor(
    private readonly evidence: RuntimeEvidence,
    private readonly names: ImageNames,
  ) {}

  async run(
    path: string,
    installedVersion: string,
    approvedCommit: string,
  ): Promise<RuntimeRelease> {
    const release = `v${installedVersion}`;
    if (!ReleaseTag.test(release) || !Commit.test(approvedCommit))
      throw new Error(
        "Expected installed release version and approved full commit SHA",
      );
    const raw = await this.evidence.readVerifiedManifest(path, approvedCommit);
    const manifest = this.parse(raw, release, approvedCommit);
    await this.evidence.verifyImage(manifest.runtime, approvedCommit);
    await this.evidence.verifyImage(manifest.agent, approvedCommit);
    return manifest;
  }

  private parse(raw: string, release: string, commit: string): RuntimeRelease {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid runtime manifest JSON");
    }
    const data = record(parsed);
    if (data.schemaVersion !== 1)
      throw new Error("Unsupported manifest schema");
    if (data.release !== release || data.commit !== commit)
      throw new Error(
        "Manifest does not match installed version and approved commit",
      );
    const platforms = data.platforms;
    if (!Array.isArray(platforms) || platforms.length !== Platforms.length)
      throw new Error("Manifest must contain both supported platforms");
    if (!Platforms.every((platform, index) => platforms[index] === platform))
      throw new Error("Manifest must contain both supported platforms");
    const images = record(data.images);
    return {
      release,
      commit,
      runtime: image(images.runtime, this.names.runtime),
      agent: image(images.agent, this.names.agent),
    };
  }
}
