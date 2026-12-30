import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  link,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, describe, it } from "node:test";
import {
  checkEnvironment,
  readDependencyManifest,
  DockerSandboxCleanup,
  execGit,
  spawnShell,
  spawnSandboxShell,
  validateDependencyLockfile,
  validateDependencyManifest,
  withoutPinnedAir,
  WorktreeCheckRunner,
} from "./worktree-check-runner.js";
import type { ShellRunner } from "./worktree-check-runner.js";

const dir = await mkdtemp(join(tmpdir(), "air-check-test-"));
after(() => rm(dir, { recursive: true, force: true }));

const SHA = "c".repeat(40);

describe("dependency input isolation", () => {
  it("reads regular files but rejects symlinks and hard links", async () => {
    const source = join(dir, "manifest-source");
    const symbolic = join(dir, "manifest-symbolic");
    const hard = join(dir, "manifest-hard");
    await writeFile(source, "{}");
    assert.equal(await readDependencyManifest(source), "{}");
    await symlink(source, symbolic);
    await assert.rejects(readDependencyManifest(symbolic));
    await link(source, hard);
    await assert.rejects(readDependencyManifest(hard), /Hard-linked/);
  });

  it("rejects directories and oversized inputs", async () => {
    await assert.rejects(readDependencyManifest(dir), /regular file/);
    const oversized = join(dir, "manifest-oversized");
    await writeFile(oversized, Buffer.alloc(16 * 1024 * 1024 + 1));
    await assert.rejects(readDependencyManifest(oversized), /size limit/);
  });
});

describe("dependency manifest policy", () => {
  it("recognizes optional and peer dependencies and rejects alternative sources", () => {
    assert.equal(
      validateDependencyManifest(
        JSON.stringify({ optionalDependencies: { pkg: "^1.2.3" } }),
      ),
      true,
    );
    assert.equal(validateDependencyManifest("{}"), false);
    for (const source of [
      "git+https://host/pkg",
      "user/repo",
      "file:../pkg",
      "https://registry.npmjs.org/pkg.tgz",
      "npm:other@1.0.0",
    ])
      assert.throws(
        () =>
          validateDependencyManifest(
            JSON.stringify({ dependencies: { pkg: source } }),
          ),
        /registry dependency/,
      );
    assert.throws(
      () =>
        validateDependencyManifest(
          JSON.stringify({ overrides: { pkg: "1.0.0" } }),
        ),
      /overrides/,
    );
    assert.throws(
      () => validateDependencyManifest(JSON.stringify({ workspaces: ["*"] })),
      /Workspaces/,
    );
  });
});

const AirUrl =
  "https://github.com/maka-raka/air/releases/download/v0.5.0-rc.7/air-delivery-core-0.5.0-rc.7.tgz";
const Sha512 = "sha512-" + "A".repeat(86) + "==";

function pinnedProject(
  air: Readonly<{ spec?: string; resolved?: string; integrity?: string }> = {},
  extra: Record<string, string> = {},
) {
  const spec = air.spec ?? AirUrl;
  return {
    manifest: JSON.stringify({
      devDependencies: { "@air/delivery-core": spec, ...extra },
    }),
    lockfile: JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { devDependencies: { "@air/delivery-core": spec, ...extra } },
        "node_modules/@air/delivery-core": {
          resolved: air.resolved ?? spec,
          integrity: air.integrity ?? Sha512,
        },
        "node_modules/http-status-codes": {
          resolved:
            "https://registry.npmjs.org/http-status-codes/-/http-status-codes-2.3.0.tgz",
          integrity: Sha512,
        },
        ...Object.fromEntries(
          Object.entries(extra).map(([name, version]) => [
            `node_modules/${name}`,
            {
              resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
              integrity: Sha512,
            },
          ]),
        ),
      },
    }),
  };
}

describe("withoutPinnedAir", () => {
  it("leaves the attested AIR release pin out of the sandbox install", () => {
    // Act
    const files = withoutPinnedAir(pinnedProject());

    // Assert
    assert.equal(validateDependencyManifest(files.manifest), false);
    const lockfile = JSON.parse(files.lockfile ?? "{}");
    assert.equal(
      lockfile.packages["node_modules/@air/delivery-core"],
      undefined,
    );
    assert.deepEqual(lockfile.packages[""].devDependencies, {});
    validateDependencyLockfile(files.lockfile ?? "");
  });

  it("keeps every other dependency for the registry install", () => {
    // Act
    const files = withoutPinnedAir(pinnedProject({}, { "left-pad": "1.3.0" }));

    // Assert
    assert.equal(validateDependencyManifest(files.manifest), true);
    assert.deepEqual(JSON.parse(files.manifest).devDependencies, {
      "left-pad": "1.3.0",
    });
  });

  for (const [name, air] of [
    [
      "another repository",
      { spec: AirUrl.replace("maka-raka/air", "evil/air") },
    ],
    [
      "a version mismatch",
      { spec: AirUrl.replace("v0.5.0-rc.7", "v0.5.0-rc.6") },
    ],
    [
      "a different resolved URL",
      { resolved: AirUrl.replace("rc.7.tgz", "rc.6.tgz") },
    ],
    ["no sha512 integrity", { integrity: "sha1-abc" }],
  ] as const)
    it(`changes nothing for ${name}`, () => {
      // Arrange
      const project = pinnedProject(air);

      // Act
      const files = withoutPinnedAir(project);

      // Assert
      assert.deepEqual(files, project);
    });
});

describe("validateDependencyLockfile", () => {
  const lockfile = (resolved: string, integrity = "sha512-abc") =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "test" },
        "node_modules/example": { resolved, integrity },
      },
    });

  it("accepts pinned HTTPS npm registry tarballs", () => {
    assert.doesNotThrow(() =>
      validateDependencyLockfile(
        lockfile("https://registry.npmjs.org/example/-/example-1.0.0.tgz"),
      ),
    );
  });

  it("rejects non-registry, HTTP and credential-bearing sources", () => {
    for (const source of [
      "https://attacker.example/package.tgz",
      "http://registry.npmjs.org/example.tgz",
      "https://user:pass@registry.npmjs.org/example.tgz",
      "file:///tmp/package.tgz",
      "git+https://github.com/example/repo",
    ]) {
      assert.throws(() => validateDependencyLockfile(lockfile(source)));
    }
  });

  it("rejects missing integrity and linked dependencies", () => {
    assert.throws(() =>
      validateDependencyLockfile(
        lockfile("https://registry.npmjs.org/example.tgz", ""),
      ),
    );
    assert.throws(() =>
      validateDependencyLockfile(
        JSON.stringify({
          lockfileVersion: 3,
          packages: { "": {}, "node_modules/example": { link: true } },
        }),
      ),
    );
  });
});

describe("checkEnvironment", () => {
  it("drops AIR settings and GitHub tokens, keeps the rest", () => {
    assert.deepEqual(
      checkEnvironment({
        PATH: "/bin",
        AIR_GITHUB_TOKEN: "t",
        AIR_AGENT_SIGNING_KEY: "k",
        GH_TOKEN: "g",
        GITHUB_TOKEN: "g",
        GH_ENTERPRISE_TOKEN: "g",
        NODE_ENV: "test",
      }),
      { PATH: "/bin", NODE_ENV: "test" },
    );
  });
});

describe("WorktreeCheckRunner", () => {
  const HARDENED = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
  ];

  function runner(exitCode: number | null, failGit = "") {
    const git: string[][] = [];
    const gitEnvs: NodeJS.ProcessEnv[] = [];
    const shells: Parameters<ShellRunner>[] = [];
    let clock = 1000;
    const check = new WorktreeCheckRunner(
      {
        repositoryRoot: "/repo",
        remote: "origin",
        command: "npm run check",
        timeoutMs: 5000,
        logDir: join(dir, "logs"),
      },
      async (args, env) => {
        git.push(args.slice(HARDENED.length));
        assert.deepEqual(args.slice(0, HARDENED.length), HARDENED);
        gitEnvs.push(env);
        if (failGit && args.includes(failGit))
          throw new Error(`git ${failGit}`);
        return "";
      },
      async (...call) => {
        shells.push(call);
        clock += 2500;
        return { exitCode };
      },
      { PATH: "/bin", AIR_GITHUB_TOKEN: "secret" },
      () => clock,
    );
    return { check, git, gitEnvs, shells };
  }

  it("fetches the commit, checks it out detached elsewhere and cleans up", async () => {
    const { check, git, gitEnvs, shells } = runner(0);

    const run = await check.run(SHA);

    assert.deepEqual(run, {
      passed: true,
      exitCode: 0,
      durationMs: 2500,
      logPath: join(dir, "logs", `${SHA}.log`),
    });
    assert.deepEqual(git[0], [
      "-C",
      "/repo",
      "fetch",
      "--no-tags",
      "-q",
      "origin",
      SHA,
    ]);
    const worktree = String(git[1]?.[6]);
    assert.deepEqual(git[1], [
      "-C",
      "/repo",
      "worktree",
      "add",
      "-q",
      "--detach",
      worktree,
      SHA,
    ]);
    assert.notEqual(worktree, "/repo");
    assert.deepEqual(git[2], [
      "-C",
      "/repo",
      "worktree",
      "remove",
      "--force",
      worktree,
    ]);
    assert.equal(shells[0]?.[0], "npm run check");
    assert.equal(shells[0]?.[1].cwd, worktree);
    assert.deepEqual(shells[0]?.[1].env, { PATH: "/bin" });
    assert.deepEqual(gitEnvs, [
      { PATH: "/bin" },
      { PATH: "/bin" },
      { PATH: "/bin" },
    ]);
    await assert.rejects(stat(worktree));
  });

  it("runs no hook from the project checkout, with a real git", async () => {
    const repo = await mkdtemp(join(dir, "repo-"));
    const env = {
      PATH: process.env.PATH,
      HOME: repo,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: string[]) => execGit(["-C", repo, ...args], env);
    await git("init", "-q");
    await git("config", "user.email", "t@example.com");
    await git("config", "user.name", "t");
    await git("commit", "-q", "--allow-empty", "-m", "base");
    const sha = (await git("rev-parse", "HEAD")).trim();
    await git("config", "core.hooksPath", ".husky");
    const leak = join(repo, "leak");
    await mkdir(join(repo, ".husky"));
    await writeFile(
      join(repo, ".husky", "post-checkout"),
      `#!/bin/sh\necho "token=$AIR_GITHUB_TOKEN" > ${leak}\n`,
      { mode: 0o755 },
    );
    const check = new WorktreeCheckRunner(
      {
        repositoryRoot: repo,
        remote: repo,
        command: "true",
        timeoutMs: 5000,
        logDir: join(repo, "logs"),
      },
      execGit,
      spawnShell,
      { ...env, AIR_GITHUB_TOKEN: "secret" },
    );

    const run = await check.run(sha);

    assert.equal(run.passed, true);
    await assert.rejects(stat(leak));
  });

  it("fails on a non-zero or missing exit code", async () => {
    assert.equal((await runner(1).check.run(SHA)).passed, false);
    assert.equal((await runner(null).check.run(SHA)).passed, false);
  });

  it("cleans up when the worktree can't be created", async () => {
    const { check, git, shells } = runner(0, "add");

    await assert.rejects(check.run(SHA), /git add/);
    assert.deepEqual(shells, []);
    assert.equal(git[2]?.[2], "worktree");
    assert.equal(git[2]?.[3], "remove");
  });
});

describe("spawnShell", () => {
  const options = (name: string, timeoutMs = 5000) => ({
    cwd: dir,
    env: { PATH: process.env.PATH },
    timeoutMs,
    logPath: join(dir, name),
  });

  it("returns the exit code and writes stdout and stderr to the log", async () => {
    const exit = await spawnShell(
      "echo out; echo err >&2; exit 3",
      options("a.log"),
    );

    assert.deepEqual(exit, { exitCode: 3 });
    assert.equal(await readFile(join(dir, "a.log"), "utf8"), "out\nerr\n");
    assert.equal((await stat(join(dir, "a.log"))).mode & 0o077, 0);
  });

  it("stops the whole process group at the timeout", async () => {
    const started = Date.now();
    const exit = await spawnShell("sleep 30 & sleep 30", options("b.log", 200));

    assert.deepEqual(exit, { exitCode: null });
    assert.ok(Date.now() - started < 5000);
  });
});

describe("DockerSandboxCleanup", () => {
  const names = ["air-check-one", "air-check-prep", "air-check-deps"] as const;

  it("accepts absent resources only after verification", async () => {
    const calls: string[][] = [];
    const cleanup = new DockerSandboxCleanup(async (args) => {
      calls.push(args);
      if (args.includes("rm")) throw new Error("already absent");
      return "";
    });

    await cleanup.execute(...names);

    assert.equal(calls.length, 6);
    assert.equal(calls.filter((args) => args[0] === "ps").length, 2);
    assert.ok(calls.some((args) => args[0] === "volume" && args[1] === "ls"));
  });

  it("rejects daemon failure and still attempts volume cleanup", async () => {
    const calls: string[][] = [];
    const cleanup = new DockerSandboxCleanup(async (args) => {
      calls.push(args);
      throw new Error("daemon unavailable");
    });

    await assert.rejects(cleanup.execute(...names), {
      name: "AggregateError",
      message: "Sandbox cleanup could not be verified",
    });
    assert.equal(calls.length, 6);
    assert.ok(calls.some((args) => args[0] === "volume" && args[1] === "ls"));
  });

  it("rejects a container left after removal", async () => {
    const cleanup = new DockerSandboxCleanup(async (args) =>
      args[0] === "ps" && args.includes("name=" + names[0]) ? names[0] : "",
    );

    await assert.rejects(
      cleanup.execute(...names),
      /cleanup could not be verified/,
    );
  });

  it("rejects a volume left after removal", async () => {
    const cleanup = new DockerSandboxCleanup(async (args) =>
      args[0] === "volume" && args[1] === "ls" ? names[2] : "",
    );

    await assert.rejects(
      cleanup.execute(...names),
      /cleanup could not be verified/,
    );
  });

  it("distinguishes similarly named resources", async () => {
    const cleanup = new DockerSandboxCleanup(async (args) => {
      const filter = args.at(-1) ?? "";
      return filter.startsWith("name=") ? filter.slice(5) + "-other" : "";
    });

    await cleanup.execute(...names);
  });
});

/**
 * Run with AIR_SANDBOX_INTEGRATION=1 after preloading the pinned Node image.
 * CI without Docker must not silently pretend it tested the sandbox.
 */
describe(
  "Docker sandbox integration",
  { skip: process.env.AIR_SANDBOX_INTEGRATION !== "1" },
  () => {
    it("executes checks without exposing operator files or write access", async () => {
      const worktree = await mkdtemp(join(dir, "sandbox-worktree-"));
      const secret = join(dir, "operator-secret");
      await writeFile(secret, "canary");
      await writeFile(join(worktree, "package.json"), "{}");
      const result = await spawnSandboxShell(
        "test -f /workspace/package.json && test ! -e " +
          secret +
          " && ! touch /workspace/should-not-write && test ! -e /root/.config/gh/hosts.yml",
        {
          cwd: worktree,
          env: { AIR_GITHUB_TOKEN: "canary", GH_TOKEN: "canary" },
          timeoutMs: 10000,
          logPath: join(dir, "sandbox-isolation.log"),
        },
      );
      assert.deepEqual(result, { exitCode: 0 });
    });

    it("does not forward operator secrets into the sandbox", async () => {
      const worktree = await mkdtemp(join(dir, "sandbox-env-"));
      const result = await spawnSandboxShell(
        'test -z "$AIR_GITHUB_TOKEN" && test -z "$GH_TOKEN" && test -z "$GITHUB_TOKEN"',
        {
          cwd: worktree,
          env: {
            AIR_GITHUB_TOKEN: "secret",
            GH_TOKEN: "secret",
            GITHUB_TOKEN: "secret",
          },
          timeoutMs: 10000,
          logPath: join(dir, "sandbox-env.log"),
        },
      );
      assert.deepEqual(result, { exitCode: 0 });
    });

    it("prepares locked dependencies for a real Node.js project", async () => {
      const result = await spawnSandboxShell(
        "node -e \"require('typescript')\"",
        {
          cwd: process.cwd(),
          env: {},
          timeoutMs: 120000,
          logPath: join(dir, "sandbox-dependencies.log"),
        },
      );
      assert.deepEqual(result, { exitCode: 0 });
    });

    it("removes dependency volumes and containers after successful checks", async () => {
      const exec = promisify(execFile);
      const snapshot = async () => {
        const containers = await exec("docker", [
          "ps",
          "--all",
          "--format",
          "{{.Names}}",
          "--filter",
          "name=air-check-air-sandbox-",
        ]);
        const volumes = await exec("docker", [
          "volume",
          "ls",
          "--format",
          "{{.Name}}",
          "--filter",
          "name=air-check-air-sandbox-",
        ]);
        return {
          containers: containers.stdout.trim(),
          volumes: volumes.stdout.trim(),
        };
      };
      const before = await snapshot();
      const result = await spawnSandboxShell("true", {
        cwd: process.cwd(),
        env: {},
        timeoutMs: 120000,
        logPath: join(dir, "sandbox-cleanup.log"),
      });
      assert.deepEqual(result, { exitCode: 0 });
      assert.deepEqual(await snapshot(), before);
    });

    it("denies direct outbound network and root privileges", async () => {
      const worktree = await mkdtemp(join(dir, "sandbox-network-"));
      const result = await spawnSandboxShell(
        'test "$(id -u)" -ne 0 && node -e \'const net = require("node:net"); const socket = net.connect(443, "192.0.2.1"); socket.on("connect", () => process.exit(1)); socket.on("error", () => process.exit(0)); socket.setTimeout(2000, () => process.exit(0));\'',
        {
          cwd: worktree,
          env: {},
          timeoutMs: 10000,
          logPath: join(dir, "sandbox-network.log"),
        },
      );
      assert.deepEqual(result, { exitCode: 0 });
    });

    it("kills detached child processes and verifies container cleanup", async () => {
      const worktree = await mkdtemp(join(dir, "sandbox-detached-"));
      const logPath = join(dir, "sandbox-detached.log");
      const command = `node -e 'const child=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>console.log(424242),4000)"],{detached:true,stdio:"inherit"}); child.unref(); console.log("child-started"); setTimeout(()=>{},30000);'`;
      const result = await spawnSandboxShell(command, {
        cwd: worktree,
        env: {},
        timeoutMs: 2000,
        logPath,
      });
      assert.deepEqual(
        result,
        { exitCode: null },
        await readFile(logPath, "utf8"),
      );
      assert.match(await readFile(logPath, "utf8"), /child-started/);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      assert.doesNotMatch(await readFile(logPath, "utf8"), /^424242$/m);
    });

    it("terminates long-running checks at the timeout", async () => {
      const worktree = await mkdtemp(join(dir, "sandbox-timeout-"));
      const started = Date.now();
      const result = await spawnSandboxShell("sleep 30", {
        cwd: worktree,
        env: {},
        timeoutMs: 500,
        logPath: join(dir, "sandbox-timeout.log"),
      });
      assert.deepEqual(result, { exitCode: null });
      assert.ok(Date.now() - started < 20000);
    });
  },
);
