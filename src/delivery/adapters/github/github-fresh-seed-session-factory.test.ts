import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import type { GitLeaseCommand } from "../local/git-lease-transport.js";
import { GitHubFreshSeedSessionFactory } from "./github-fresh-seed-session-factory.js";
import type { HttpRequest } from "./github-rest-client.js";

const execute = promisify(execFile);
const Ref = "refs/heads/air/issue-12";
const Remote = "https://github.com/example/project.git";
const Token = "read-fixture";
const Authorization = "AIR_GIT_AUTHORIZATION";

class Fixture {
  readonly source: string;
  readonly remote: string;
  readonly staging: string;
  readonly bundle: string;
  base = "";
  head = "";
  remoteHead = "";
  remoteIds = [42, 42];
  apiRef = Ref;
  failFetch = false;
  fetched = 0;

  constructor(readonly root: string) {
    this.source = join(root, "source");
    this.remote = join(root, "remote.git");
    this.staging = join(root, "staging");
    this.bundle = join(root, "change.bundle");
  }

  async setup() {
    await mkdir(this.staging, { mode: 0o700 });
    await this.git(["init", this.source]);
    await this.git(["init", "--bare", this.remote]);
    await this.git([
      "-C",
      this.source,
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    await this.git(["-C", this.source, "config", "user.name", "Fixture"]);
    this.base = await this.commit("base");
    this.head = await this.commit("change");
    this.remoteHead = this.base;
    await this.publish(this.base);
    await this.git([
      "-C",
      this.source,
      "bundle",
      "create",
      this.bundle,
      "--all",
    ]);
  }

  async git(args: string[]) {
    const { stdout } = await execute("git", args, {
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    return stdout.trim();
  }

  async commit(contents: string) {
    await writeFile(join(this.source, "safe.ts"), contents);
    await this.git(["-C", this.source, "add", "--all"]);
    await this.git(["-C", this.source, "commit", "-m", contents]);
    return this.git(["-C", this.source, "rev-parse", "HEAD"]);
  }

  async publish(sha: string) {
    await this.git(["-C", this.source, "push", this.remote, `${sha}:${Ref}`]);
  }

  proposal() {
    return {
      repositoryId: 42,
      issue: 12,
      ref: Ref,
      expectedHead: this.base,
      newHead: this.head,
      changedPaths: [],
    };
  }

  readonly request: HttpRequest = async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, "Bearer " + Token);
    const path = new URL(url).pathname;
    const body = this.payload(path);
    return { ok: true, status: 200, json: async () => body };
  };

  private payload(path: string): unknown {
    const repo = "/repos/example/project";
    if (path === repo)
      return { id: this.remoteIds.shift(), full_name: "example/project" };
    if (path === repo + "/git/ref/heads/air%2Fissue-12")
      return {
        ref: this.apiRef,
        object: { sha: this.remoteHead, type: "commit" },
      };
    throw new Error("Unexpected endpoint");
  }

  /** Replaces only the HTTPS fetch with a real local Git fetch. */
  readonly run: GitLeaseCommand = async (args, options) => {
    assert.equal(options.env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(options.env.GIT_TERMINAL_PROMPT, "0");
    if (!args.includes("fetch")) {
      assert.equal(options.env[Authorization], undefined);
      const { stdout } = await execute("git", args, options);
      return stdout;
    }
    this.fetched++;
    assert.equal(
      options.env[Authorization],
      "Authorization: Basic " +
        Buffer.from("x-access-token:" + Token).toString("base64"),
    );
    assert.equal(args.some((arg) => arg.includes(Token)), false);
    assert.ok(args.includes("http.followRedirects=false"));
    assert.ok(args.includes("http.sslVerify=true"));
    assert.ok(args.includes("credential.helper="));
    assert.ok(args.includes("fetch.fsckObjects=true"));
    assert.ok(args.includes("--no-recurse-submodules"));
    assert.ok(args.includes(Remote));
    assert.equal(args.at(-1), Ref + ":refs/heads/air-seed");
    if (this.failFetch) throw new Error("fixture transport failure");
    const local = args
      .filter((arg) => !arg.startsWith("--config-env="))
      .map((arg) => {
        if (arg === "protocol.https.allow=always")
          return "protocol.file.allow=always";
        if (arg === Remote) return this.remote;
        return arg;
      });
    const { stdout } = await execute("git", local, options);
    return stdout;
  };

  factory() {
    return new GitHubFreshSeedSessionFactory(
      {
        owner: "example",
        repo: "project",
        repositoryId: 42,
        root: this.staging,
        readToken: Token,
        request: this.request,
      },
      this.run,
    );
  }
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "air-fresh-seed-"));
  const fixture = new Fixture(root);
  try {
    await fixture.setup();
    await run(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("GitHubFreshSeedSessionFactory", () => {
  it("seeds a private quarantine from the exact fetched HEAD", async () =>
    withFixture(async (f) => {
      const session = await f.factory().open(f.bundle, f.proposal());
      try {
        assert.equal(
          await f.git([
            "--git-dir",
            session.repository,
            "cat-file",
            "-t",
            f.base,
          ]),
          "commit",
        );
        await assert.rejects(
          f.git(["--git-dir", session.repository, "cat-file", "-t", f.head]),
        );
        const config = await f.git([
          "--git-dir",
          session.repository,
          "config",
          "--local",
          "--list",
        ]);
        assert.equal(config.includes(Token), false);
        assert.equal(config.includes(Remote), false);
        assert.equal(f.fetched, 1);
        const names = await readdir(f.staging);
        assert.equal(names.length, 1);
        assert.ok(names[0].startsWith("request-"));
      } finally {
        await session.dispose();
      }
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("isolates concurrent refreshes and quarantine cleanup", async () =>
    withFixture(async (f) => {
      f.remoteIds = [42, 42, 42, 42];
      const factory = f.factory();
      const [first, second] = await Promise.all([
        factory.open(f.bundle, f.proposal()),
        factory.open(f.bundle, f.proposal()),
      ]);
      try {
        assert.notEqual(first.repository, second.repository);
        assert.equal(f.fetched, 2);
        assert.equal((await readdir(f.staging)).length, 2);
        await first.dispose();
        assert.equal(
          await f.git([
            "--git-dir",
            second.repository,
            "cat-file",
            "-t",
            f.base,
          ]),
          "commit",
        );
      } finally {
        await Promise.all([first.dispose(), second.dispose()]);
      }
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("rejects wrong identity or stale API HEAD before fetch", async () => {
    for (const change of [
      (f: Fixture) => (f.remoteIds = [43, 43]),
      (f: Fixture) => (f.remoteHead = f.head),
      (f: Fixture) => (f.apiRef = "refs/heads/air/issue-13"),
    ])
      await withFixture(async (f) => {
        change(f);
        await assert.rejects(f.factory().open(f.bundle, f.proposal()));
        assert.equal(f.fetched, 0);
        assert.deepEqual(await readdir(f.staging), []);
      });
  });

  it("rejects a real branch race between API and Git", async () =>
    withFixture(async (f) => {
      await f.publish(f.head);
      await assert.rejects(f.factory().open(f.bundle, f.proposal()));
      assert.equal(f.fetched, 1);
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("denies a changed repository identity after fetch", async () =>
    withFixture(async (f) => {
      f.remoteIds = [42, 43];
      await assert.rejects(f.factory().open(f.bundle, f.proposal()));
      assert.equal(f.fetched, 1);
      assert.deepEqual(await readdir(f.staging), []);
    }));

  it("removes the private seed when fetching or copying fails", async () => {
    await withFixture(async (f) => {
      f.failFetch = true;
      await assert.rejects(f.factory().open(f.bundle, f.proposal()));
      assert.deepEqual(await readdir(f.staging), []);
    });
    await withFixture(async (f) => {
      await rm(f.bundle);
      await assert.rejects(f.factory().open(f.bundle, f.proposal()));
      assert.deepEqual(await readdir(f.staging), []);
    });
  });

  it("rejects untrusted root and proposal without a fetch", async () =>
    withFixture(async (f) => {
      await assert.rejects(
        f.factory().open(f.bundle, { ...f.proposal(), ref: "refs/heads/main" }),
      );
      await chmod(f.staging, 0o755);
      await assert.rejects(f.factory().open(f.bundle, f.proposal()));
      assert.deepEqual(await readdir(f.staging), []);
      assert.equal(f.fetched, 0);
    }));
});
