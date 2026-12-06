import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { QuarantinedChangedPathsReader } from "./quarantined-changed-paths-reader.js";
import { GitQuarantineSessionFactory } from "./git-quarantine-session-factory.js";
import { QuarantinedGitPublisher } from "./quarantined-git-publisher.js";
import {
  BrokerFailure,
  TrustedPushBroker,
  TrustedPushEvidenceProvider,
} from "./trusted-push-broker.js";
import type { PushEvidence } from "../github/push-authorization-policy.js";
import { PushDecisionReason } from "../github/push-authorization-policy.js";
import {
  TrustedPushValidationPipeline,
  ValidationFailure,
} from "./trusted-push-validation-pipeline.js";

const execute = promisify(execFile);
const Ref = "refs/heads/air/issue-42";
const Issue = 42;

class GitFixture {
  constructor(
    readonly root: string,
    readonly source: string,
    readonly quarantine: string,
    readonly bundle: string,
    readonly remote: string,
  ) {}

  static async create(): Promise<GitFixture> {
    const root = await mkdtemp(join(tmpdir(), "air-trusted-git-"));
    const fixture = new GitFixture(
      root,
      join(root, "source"),
      join(root, "quarantine.git"),
      join(root, "proposal.bundle"),
      join(root, "remote.git"),
    );
    await mkdir(join(root, "staging"), { mode: 0o700 });
    await fixture.git(["init", fixture.source]);
    await fixture.git(["init", "--bare", fixture.quarantine]);
    await fixture.git(["init", "--bare", fixture.remote]);
    await fixture.git([
      "-C",
      fixture.source,
      "config",
      "user.email",
      "ci@example.invalid",
    ]);
    await fixture.git(["-C", fixture.source, "config", "user.name", "CI"]);
    return fixture;
  }

  async git(args: string[]): Promise<string> {
    const { stdout } = await execute("git", args, {
      timeout: 15_000,
      maxBuffer: 128 * 1024,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return stdout.trim();
  }

  async commit(path: string, contents: string): Promise<string> {
    const { mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(join(this.source, path)), { recursive: true });
    await writeFile(join(this.source, path), contents);
    await this.git(["-C", this.source, "add", "--all"]);
    await this.git(["-C", this.source, "commit", "-m", "fixture"]);
    return this.git(["-C", this.source, "rev-parse", "HEAD"]);
  }

  async seed(expectedHead: string): Promise<void> {
    await this.git([
      "--git-dir",
      this.quarantine,
      "fetch",
      "--no-tags",
      this.source,
      expectedHead,
    ]);
  }

  async pack(): Promise<void> {
    await this.git([
      "-C",
      this.source,
      "bundle",
      "create",
      this.bundle,
      "--all",
    ]);
  }

  async setRemoteHead(head: string): Promise<void> {
    await this.git(["-C", this.source, "push", this.remote, `${head}:${Ref}`]);
  }

  async remoteHead(): Promise<string> {
    return this.git(["--git-dir", this.remote, "rev-parse", Ref]);
  }

  sessions(): GitQuarantineSessionFactory {
    return new GitQuarantineSessionFactory(
      join(this.root, "staging"),
      this.remote,
      42,
    );
  }

  async staged(): Promise<string[]> {
    return readdir(join(this.root, "staging"));
  }

  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}

function proposal(expectedHead: string, newHead: string) {
  return {
    repositoryId: 42,
    issue: Issue,
    ref: Ref,
    expectedHead,
    newHead,
    changedPaths: ["safe.ts"],
  };
}

function evidence(expectedHead: string, newHead: string) {
  return {
    authorized: true,
    repositoryId: 42,
    issue: Issue,
    ref: Ref,
    currentHead: expectedHead,
    approvedCommit: newHead,
  };
}

test("real Git bundle allows an approved safe descendant", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(base);
    await fixture.pack();
    const decision = await new TrustedPushValidationPipeline().validate(
      fixture.bundle,
      fixture.quarantine,
      proposal(base, head),
      evidence(base, head),
    );
    assert.deepEqual(decision, { allowed: true });
  } finally {
    await fixture.dispose();
  }
});

test("real Git objects reject a protected workflow change", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit(
      ".github/workflows/ci.yml",
      "name: unsafe",
    );
    await fixture.seed(base);
    await fixture.pack();
    const decision = await new TrustedPushValidationPipeline().validate(
      fixture.bundle,
      fixture.quarantine,
      proposal(base, head),
      evidence(base, head),
    );
    assert.deepEqual(decision, {
      allowed: false,
      reason: PushDecisionReason.ForbiddenPath,
    });
  } finally {
    await fixture.dispose();
  }
});

test("real Git objects reject a non-descendant commit", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.git(["-C", fixture.source, "branch", "base-ref", base]);
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(head);
    await fixture.pack();
    const decision = await new TrustedPushValidationPipeline().validate(
      fixture.bundle,
      fixture.quarantine,
      proposal(head, base),
      evidence(head, base),
    );
    assert.deepEqual(decision, {
      allowed: false,
      reason: ValidationFailure.Ancestry,
    });
  } finally {
    await fixture.dispose();
  }
});

test("real Git bundle rejects an unadvertised proposed commit", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(base);
    await fixture.pack();
    const decision = await new TrustedPushValidationPipeline().validate(
      fixture.bundle,
      fixture.quarantine,
      proposal(base, "f".repeat(40)),
      evidence(base, head),
    );
    assert.deepEqual(decision, {
      allowed: false,
      reason: ValidationFailure.Import,
    });
  } finally {
    await fixture.dispose();
  }
});

class IntegrationEvidence extends TrustedPushEvidenceProvider {
  constructor(private readonly value: PushEvidence) {
    super();
  }
  override async load() {
    return this.value;
  }
}

test("broker publishes only the validated commit from quarantine into a separate bare remote", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.setRemoteHead(base);
    await fixture.seed(base);
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.pack();
    const broker = new TrustedPushBroker(
      new IntegrationEvidence(evidence(base, head)),
      fixture.sessions(),
      new TrustedPushValidationPipeline(),
      new QuarantinedGitPublisher(42, fixture.remote),
    );
    assert.deepEqual(
      await broker.publish({
        bundlePath: fixture.bundle,
        proposal: proposal(base, head),
      }),
      { allowed: true },
    );
    assert.equal(await fixture.remoteHead(), head);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("exact lease refuses an intervening fast-forward even when proposed commit descends from it", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.setRemoteHead(base);
    await fixture.seed(base);
    const intermediate = await fixture.commit("src/first.ts", "another writer");
    const head = await fixture.commit("src/second.ts", "safe");
    await fixture.pack();
    const publisher = new QuarantinedGitPublisher(42, fixture.remote);
    const broker = new TrustedPushBroker(
      new IntegrationEvidence(evidence(base, head)),
      fixture.sessions(),
      new TrustedPushValidationPipeline(),
      {
        async publish(quarantine, validated) {
          // Simulate a concurrent writer after validation but before publication.
          await fixture.setRemoteHead(intermediate);
          return publisher.publish(quarantine, validated);
        },
      },
    );
    assert.deepEqual(
      await broker.publish({
        bundlePath: fixture.bundle,
        proposal: proposal(base, head),
      }),
      { allowed: false, reason: BrokerFailure.PublicationFailed },
    );
    assert.equal(await fixture.remoteHead(), intermediate);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("publisher refuses a stale replay when the remote already contains the proposed commit", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(head);
    await fixture.setRemoteHead(head);
    const publisher = new QuarantinedGitPublisher(42, fixture.remote);
    assert.equal(
      await publisher.publish(fixture.quarantine, proposal(base, head)),
      false,
    );
    assert.equal(await fixture.remoteHead(), head);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("publisher refuses a non-fast-forward even with matching lease and local objects", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(head);
    await fixture.setRemoteHead(head);
    const publisher = new QuarantinedGitPublisher(42, fixture.remote);
    assert.equal(
      await publisher.publish(fixture.quarantine, proposal(head, base)),
      false,
    );
    assert.equal(await fixture.remoteHead(), head);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("publisher refuses mismatched repository identity and ref", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(head);
    await fixture.setRemoteHead(base);
    const publisher = new QuarantinedGitPublisher(42, fixture.remote);
    assert.equal(
      await publisher.publish(fixture.quarantine, {
        ...proposal(base, head),
        repositoryId: 43,
      }),
      false,
    );
    assert.equal(
      await publisher.publish(fixture.quarantine, {
        ...proposal(base, head),
        ref: "refs/heads/main",
      }),
      false,
    );
    assert.equal(await fixture.remoteHead(), base);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("broker never publishes a protected path change", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.setRemoteHead(base);
    await fixture.seed(base);
    const head = await fixture.commit(
      ".github/workflows/ci.yml",
      "name: unsafe",
    );
    await fixture.pack();
    const broker = new TrustedPushBroker(
      new IntegrationEvidence(evidence(base, head)),
      fixture.sessions(),
      new TrustedPushValidationPipeline(),
      new QuarantinedGitPublisher(42, fixture.remote),
    );
    assert.deepEqual(
      await broker.publish({
        bundlePath: fixture.bundle,
        proposal: proposal(base, head),
      }),
      { allowed: false, reason: PushDecisionReason.ForbiddenPath },
    );
    assert.equal(await fixture.remoteHead(), base);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("publisher does not create a missing branch with an existing-head lease", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(head);
    const publisher = new QuarantinedGitPublisher(42, fixture.remote);
    assert.equal(
      await publisher.publish(fixture.quarantine, proposal(base, head)),
      false,
    );
    await assert.rejects(fixture.remoteHead());
  } finally {
    await fixture.dispose();
  }
});

test("broker rejects a protected path changed and restored before the proposed head", async () => {
  const fixture = await GitFixture.create();
  try {
    const path = ".github/workflows/ci.yml";
    const base = await fixture.commit(path, "name: trusted");
    await fixture.setRemoteHead(base);
    await fixture.seed(base);
    await fixture.commit(path, "name: untrusted");
    await fixture.commit(path, "name: trusted");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.pack();
    const broker = new TrustedPushBroker(
      new IntegrationEvidence(evidence(base, head)),
      fixture.sessions(),
      new TrustedPushValidationPipeline(),
      new QuarantinedGitPublisher(42, fixture.remote),
    );
    assert.deepEqual(
      await broker.publish({
        bundlePath: fixture.bundle,
        proposal: proposal(base, head),
      }),
      { allowed: false, reason: PushDecisionReason.ForbiddenPath },
    );
    assert.equal(await fixture.remoteHead(), base);
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("rejects protected changes on a merged side branch even when reverted", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("docs/CODEOWNERS", "* @trusted");
    await fixture.seed(base);
    await fixture.git(["-C", fixture.source, "branch", "side"]);
    await fixture.commit("src/main.ts", "safe");
    const main = await fixture.git([
      "-C",
      fixture.source,
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    await fixture.git(["-C", fixture.source, "checkout", "side"]);
    await fixture.commit("docs/CODEOWNERS", "* @untrusted");
    await fixture.commit("docs/CODEOWNERS", "* @trusted");
    await fixture.commit("src/side.ts", "safe");
    await fixture.git(["-C", fixture.source, "checkout", main]);
    await fixture.git([
      "-C",
      fixture.source,
      "merge",
      "--no-ff",
      "side",
      "-m",
      "merge",
    ]);
    const head = await fixture.git(["-C", fixture.source, "rev-parse", "HEAD"]);
    await fixture.pack();
    assert.deepEqual(
      await new TrustedPushValidationPipeline().validate(
        fixture.bundle,
        fixture.quarantine,
        proposal(base, head),
        evidence(base, head),
      ),
      { allowed: false, reason: PushDecisionReason.ForbiddenPath },
    );
  } finally {
    await fixture.dispose();
  }
});

test("checks a merge against its second parent even if its first-parent diff is safe", async () => {
  const fixture = await GitFixture.create();
  try {
    const ancestor = await fixture.commit("README.md", "base");
    await fixture.git(["-C", fixture.source, "branch", "side", ancestor]);
    const base = await fixture.commit("CODEOWNERS", "* @trusted");
    await fixture.seed(base);
    const main = await fixture.git([
      "-C",
      fixture.source,
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    await fixture.git(["-C", fixture.source, "checkout", "side"]);
    await fixture.commit("src/side.ts", "safe");
    await fixture.git(["-C", fixture.source, "checkout", main]);
    await fixture.git([
      "-C",
      fixture.source,
      "merge",
      "--no-ff",
      "side",
      "-m",
      "merge",
    ]);
    const head = await fixture.git(["-C", fixture.source, "rev-parse", "HEAD"]);
    await fixture.pack();
    assert.deepEqual(
      await new TrustedPushValidationPipeline().validate(
        fixture.bundle,
        fixture.quarantine,
        proposal(base, head),
        evidence(base, head),
      ),
      { allowed: false, reason: PushDecisionReason.ForbiddenPath },
    );
  } finally {
    await fixture.dispose();
  }
});

test("accepts safe merge history and intermediate empty commits", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("CODEOWNERS", "* @trusted");
    await fixture.seed(base);
    await fixture.git(["-C", fixture.source, "branch", "side"]);
    await fixture.commit("src/main.ts", "safe");
    const main = await fixture.git([
      "-C",
      fixture.source,
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    await fixture.git(["-C", fixture.source, "checkout", "side"]);
    await fixture.git([
      "-C",
      fixture.source,
      "commit",
      "--allow-empty",
      "-m",
      "empty",
    ]);
    await fixture.commit("src/side.ts", "safe");
    await fixture.git(["-C", fixture.source, "checkout", main]);
    await fixture.git([
      "-C",
      fixture.source,
      "merge",
      "--no-ff",
      "side",
      "-m",
      "merge",
    ]);
    const head = await fixture.git(["-C", fixture.source, "rev-parse", "HEAD"]);
    await fixture.pack();
    assert.deepEqual(
      await new TrustedPushValidationPipeline().validate(
        fixture.bundle,
        fixture.quarantine,
        proposal(base, head),
        evidence(base, head),
      ),
      { allowed: true },
    );
  } finally {
    await fixture.dispose();
  }
});

test("fails closed instead of truncating history beyond the commit budget", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.seed(base);
    let head = await fixture.commit("src/safe.ts", "safe");
    const tree = await fixture.git([
      "-C",
      fixture.source,
      "rev-parse",
      "HEAD^{tree}",
    ]);
    for (let index = 0; index < 128; index++) {
      head = await fixture.git([
        "-C",
        fixture.source,
        "commit-tree",
        tree,
        "-p",
        head,
        "-m",
        `commit ${index}`,
      ]);
    }
    await fixture.git([
      "-C",
      fixture.source,
      "update-ref",
      "refs/heads/long-history",
      head,
    ]);
    await fixture.pack();
    assert.deepEqual(
      await new TrustedPushValidationPipeline().validate(
        fixture.bundle,
        fixture.quarantine,
        proposal(base, head),
        evidence(base, head),
      ),
      { allowed: false, reason: ValidationFailure.ChangedPaths },
    );
  } finally {
    await fixture.dispose();
  }
});

test("rejects renaming a protected file to an unprotected path and back", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("CODEOWNERS", "* @trusted");
    await fixture.seed(base);
    await fixture.git(["-C", fixture.source, "mv", "CODEOWNERS", "owners.txt"]);
    await fixture.git(["-C", fixture.source, "commit", "-m", "rename"]);
    await fixture.git(["-C", fixture.source, "mv", "owners.txt", "CODEOWNERS"]);
    await fixture.git(["-C", fixture.source, "commit", "-m", "restore"]);
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.pack();
    assert.deepEqual(
      await new TrustedPushValidationPipeline().validate(
        fixture.bundle,
        fixture.quarantine,
        proposal(base, head),
        evidence(base, head),
      ),
      { allowed: false, reason: PushDecisionReason.ForbiddenPath },
    );
  } finally {
    await fixture.dispose();
  }
});

test("rejects incomplete shallow quarantine history", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.seed(head);
    await writeFile(join(fixture.quarantine, "shallow"), base + "\n");
    assert.equal(
      await new QuarantinedChangedPathsReader().read(
        fixture.quarantine,
        base,
        head,
      ),
      null,
    );
  } finally {
    await fixture.dispose();
  }
});

test("rejects a path budget exceeded cumulatively across intermediate commits", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.seed(base);
    for (const batch of ["first", "second"]) {
      await Promise.all(
        Array.from({ length: 150 }, (_, index) =>
          writeFile(join(fixture.source, `${batch}-${index}.txt`), "temporary"),
        ),
      );
      await fixture.git(["-C", fixture.source, "add", "--all"]);
      await fixture.git(["-C", fixture.source, "commit", "-m", batch]);
      await fixture.git([
        "-C",
        fixture.source,
        "rm",
        ...Array.from({ length: 150 }, (_, index) => `${batch}-${index}.txt`),
      ]);
      await fixture.git(["-C", fixture.source, "commit", "-m", "remove"]);
    }
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.pack();
    assert.deepEqual(
      await new TrustedPushValidationPipeline().validate(
        fixture.bundle,
        fixture.quarantine,
        proposal(base, head),
        evidence(base, head),
      ),
      { allowed: false, reason: ValidationFailure.ChangedPaths },
    );
  } finally {
    await fixture.dispose();
  }
});

test("concurrent sessions own independent bare object databases and immutable bundle snapshots", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.setRemoteHead(base);
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.pack();
    const original = await readFile(fixture.bundle);
    const sessions = fixture.sessions();
    const [first, second] = await Promise.all([
      sessions.open(fixture.bundle, proposal(base, head)),
      sessions.open(fixture.bundle, proposal(base, head)),
    ]);
    try {
      assert.notEqual(first.repository, second.repository);
      assert.notEqual(first.bundlePath, second.bundlePath);
      assert.equal(
        (await lstat(join(first.repository, ".."))).mode & 0o777,
        0o700,
      );
      assert.equal((await lstat(first.bundlePath)).mode & 0o777, 0o600);
      await assert.rejects(
        lstat(join(first.repository, "objects/info/alternates")),
      );
      await assert.rejects(
        fixture.git(["--git-dir", first.repository, "cat-file", "-t", head]),
      );
      await writeFile(fixture.bundle, "mutated after staging");
      assert.deepEqual(await readFile(first.bundlePath), original);
      assert.deepEqual(await readFile(second.bundlePath), original);
      assert.deepEqual(
        await new TrustedPushValidationPipeline().validate(
          first.bundlePath,
          first.repository,
          proposal(base, head),
          evidence(base, head),
        ),
        { allowed: true },
      );
      assert.equal(
        await fixture.git([
          "--git-dir",
          first.repository,
          "cat-file",
          "-t",
          head,
        ]),
        "commit",
      );
      await assert.rejects(
        fixture.git(["--git-dir", second.repository, "cat-file", "-t", head]),
      );
      await first.dispose();
      assert.equal(
        await fixture.git([
          "--git-dir",
          second.repository,
          "cat-file",
          "-t",
          base,
        ]),
        "commit",
      );
    } finally {
      await first.dispose();
      await second.dispose();
    }
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("rejects linked ingress, wrong repository, missing seed and unsafe staging root without residue", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.setRemoteHead(base);
    const head = await fixture.commit("src/safe.ts", "safe");
    await fixture.pack();
    const sessions = fixture.sessions();
    const request = proposal(base, head);
    const symbolic = join(fixture.root, "symbolic.bundle");
    await symlink(fixture.bundle, symbolic);
    await assert.rejects(sessions.open(symbolic, request));
    const hard = join(fixture.root, "hard.bundle");
    await link(fixture.bundle, hard);
    await assert.rejects(sessions.open(fixture.bundle, request));
    await rm(hard);
    await assert.rejects(
      sessions.open(fixture.bundle, { ...request, repositoryId: 43 }),
    );
    await assert.rejects(
      sessions.open(fixture.bundle, {
        ...request,
        expectedHead: "c".repeat(40),
      }),
    );
    assert.deepEqual(await fixture.staged(), []);
    await chmod(join(fixture.root, "staging"), 0o755);
    await assert.rejects(sessions.open(fixture.bundle, request));
    assert.deepEqual(await fixture.staged(), []);
  } finally {
    await fixture.dispose();
  }
});

test("broker removes failed-import quarantine and leaves the remote unchanged", async () => {
  const fixture = await GitFixture.create();
  try {
    const base = await fixture.commit("README.md", "base");
    await fixture.setRemoteHead(base);
    const head = await fixture.commit("src/safe.ts", "safe");
    await writeFile(fixture.bundle, "not a Git bundle");
    const broker = new TrustedPushBroker(
      new IntegrationEvidence(evidence(base, head)),
      fixture.sessions(),
      new TrustedPushValidationPipeline(),
      new QuarantinedGitPublisher(42, fixture.remote),
    );
    assert.deepEqual(
      await broker.publish({
        bundlePath: fixture.bundle,
        proposal: proposal(base, head),
      }),
      { allowed: false, reason: ValidationFailure.Import },
    );
    assert.deepEqual(await fixture.staged(), []);
    assert.equal(await fixture.remoteHead(), base);
  } finally {
    await fixture.dispose();
  }
});
