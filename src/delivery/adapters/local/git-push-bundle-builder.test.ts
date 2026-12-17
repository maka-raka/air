import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { GitPushBundleBuilder } from "./git-push-bundle-builder.js";

const execute = promisify(execFile);
const Ref = "refs/heads/air/issue-12";

class Fixture {
  base = "";
  head = "";

  constructor(readonly root: string) {}

  async setup() {
    await this.git(["init", "-b", "air/issue-12"]);
    await this.git(["config", "user.email", "fixture@example.invalid"]);
    await this.git(["config", "user.name", "Fixture"]);
    this.base = await this.commit("base");
    this.head = await this.commit("change");
  }

  async git(args: string[]) {
    const { stdout } = await execute("git", args, {
      cwd: this.root,
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    return stdout.trim();
  }

  async commit(content: string) {
    await writeFile(join(this.root, "safe.ts"), content);
    await this.git(["add", "--all"]);
    await this.git(["commit", "-m", content]);
    return this.git(["rev-parse", "HEAD"]);
  }

  proposal() {
    return {
      repositoryId: 42,
      issue: 12,
      ref: Ref,
      expectedHead: this.base,
      newHead: this.head,
    };
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "air-agent-bundle-"));
  try {
    const f = new Fixture(root);
    await f.setup();
    await run(f);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("GitPushBundleBuilder", () => {
  it("creates an incremental bundle for the reviewed ref", async () =>
    withFixture(async (f) => {
      const before = await f.git(["show-ref"]);
      const bytes = await new GitPushBundleBuilder(f.root).build(f.proposal());
      const bundle = join(f.root, "candidate.bundle");
      await writeFile(bundle, bytes);
      const heads = await f.git(["bundle", "list-heads", bundle]);
      assert.equal(heads, f.head + " " + Ref);
      await f.git(["bundle", "verify", bundle]);
      assert.equal(await f.git(["show-ref"]), before);
    }));

  it("rejects mismatched branch, no-op and invalid ref or SHA", async () =>
    withFixture(async (f) => {
      const builder = new GitPushBundleBuilder(f.root);
      const proposal = f.proposal();
      for (const invalid of [
        { ...proposal, newHead: f.base },
        { ...proposal, newHead: "c".repeat(40) },
        { ...proposal, ref: "refs/heads/main" },
        { ...proposal, expectedHead: "--all" },
      ]) {
        await assert.rejects(builder.build(invalid));
      }
    }));

  it("rejects the old SHA if it is not an ancestor", async () =>
    withFixture(async (f) => {
      await f.git(["checkout", "--detach", f.base]);
      const sibling = await f.commit("sibling");
      const proposal = { ...f.proposal(), expectedHead: sibling };
      await assert.rejects(new GitPushBundleBuilder(f.root).build(proposal));
    }));
});
