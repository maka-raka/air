import { readFile } from "node:fs/promises";
import { RuntimeAttestation } from "../adapters/local/runtime-attestation.js";
import { VerifyRuntimeRelease } from "../application/verify-runtime-release.js";

const Verify = "verify";
const Usage = "Usage: air docker verify <manifest-file> <approved-commit-sha>";
const Images = {
  runtime: "ghcr.io/maka-raka/air",
  agent: "ghcr.io/maka-raka/air-agent",
} as const;

export async function verifyRuntimeRelease(
  args: readonly string[],
): Promise<string> {
  const [action, path, commit, ...rest] = args;
  if (action !== Verify || rest.length > 0) throw new Error(Usage);
  if (!path || !commit) throw new Error(Usage);
  const pkg = JSON.parse(
    await readFile(
      new URL("../../../../package.json", import.meta.url),
      "utf8",
    ),
  ) as { version: string };
  const release = await new VerifyRuntimeRelease(
    new RuntimeAttestation(),
    Images,
  ).run(path, pkg.version, commit);
  return `Verified ${release.release} (${release.commit})\nRuntime: ${release.runtime}\nAgent: ${release.agent}\nNo containers started.`;
}
