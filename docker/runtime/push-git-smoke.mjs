// The contained push broker's git steps inside the runtime image (#195): a
// real bundle is verified and imported into a quarantine repository, its
// ancestry checked and its changed paths read. These are the steps that
// failed live when the image had no git. Credential-free, --network none.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QuarantinedGitBundleImporter } from "/opt/air/dist/src/delivery/adapters/local/quarantined-git-bundle-importer.js";
import { QuarantinedCommitAncestryVerifier } from "/opt/air/dist/src/delivery/adapters/local/quarantined-commit-ancestry-verifier.js";
import { QuarantinedChangedPathsReader } from "/opt/air/dist/src/delivery/adapters/local/quarantined-changed-paths-reader.js";

const env = {
  PATH: process.env.PATH,
  HOME: "/tmp",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const root = mkdtempSync("/tmp/air-push-git-");

console.log(git(root, "--version"));
const work = join(root, "work");
git(root, "init", "-q", "-b", "main", work);
writeFileSync(join(work, "score.js"), "export const a = 1;\n");
git(work, "add", ".");
git(work, "commit", "-q", "-m", "base");
const base = git(work, "rev-parse", "HEAD");
writeFileSync(join(work, "score.js"), "export const a = 2;\n");
writeFileSync(join(work, "score.test.js"), "// test\n");
git(work, "add", ".");
git(work, "commit", "-q", "-m", "change");
const head = git(work, "rev-parse", "HEAD");
const bundle = join(root, "push.bundle");
git(work, "bundle", "create", bundle, `${base}..main`);

// The broker's quarantine starts from the verified remote base.
const quarantine = join(root, "quarantine.git");
git(root, "init", "-q", "--bare", quarantine);
git(root, "--git-dir", quarantine, "fetch", "-q", "--no-tags", work, base);

assert.equal(await new QuarantinedGitBundleImporter().import(bundle, quarantine, head), true);
console.log("PASS: bundle verified and imported into quarantine");
assert.equal(await new QuarantinedCommitAncestryVerifier().verify(quarantine, base, head), true);
console.log("PASS: proposed head descends from the expected head");
assert.deepEqual(
  [...(await new QuarantinedChangedPathsReader().read(quarantine, base, head))].sort(),
  ["score.js", "score.test.js"],
);
console.log("PASS: changed paths read from quarantine");
