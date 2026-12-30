import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { EgressProfile } from "./egress-connect-proxy.js";
import {
  readEgressSettings,
  requireInternalNetwork,
} from "./docker-egress-network.js";
import type {
  CheckRun,
  CheckRunnerPort,
} from "../../application/project-check.js";

/** Runs git without a shell, in `env`, and returns its stdout. */
export type GitRunner = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;

const execFileAsync = promisify(execFile);

export const execGit: GitRunner = async (args, env) =>
  (await execFileAsync("git", [...args], { env, maxBuffer: 1024 * 1024 }))
    .stdout;

/**
 * Git settings that would run code from the project checkout, which the
 * agent can write to: hooks (including a `core.hooksPath` such as husky's)
 * and an fsmonitor command. Every git call of the check turns them off.
 */
const NO_REPOSITORY_CODE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const;

export type ShellExit = Readonly<{ exitCode: number | null }>;

/** Runs `command` in a shell; stdout and stderr go to `logPath`. */
export type ShellRunner = (
  command: string,
  options: Readonly<{
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    logPath: string;
  }>,
) => Promise<ShellExit>;

/**
 * Variables the checked code must not see: AIR's settings, tokens and
 * signing keys (`.env.air` is loaded into the environment), and the
 * GitHub CLI's tokens.
 */
const SECRET = /^(AIR_|GH_TOKEN$|GITHUB_TOKEN$|GH_ENTERPRISE_TOKEN$)/;

export function checkEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !SECRET.test(name)),
  );
}

/** Spawns the check in its own process group, so a timeout stops all of it. */
export const spawnShell: ShellRunner = async (command, options) => {
  const log = await open(options.logPath, "w", 0o600);
  try {
    return await new Promise<ShellExit>((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", log.fd, log.fd],
        detached: true,
      });
      let stopped = false;
      const timer = setTimeout(() => {
        stopped = true;
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      }, options.timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        // A shell may report its killed child as 137: a timeout is a stop.
        resolve({ exitCode: stopped ? null : code });
      });
    });
  } finally {
    await log.close();
  }
};

/**
 * Runs untrusted checks in an isolated Docker container, never on the operator host.
 * A missing Docker daemon fails closed. No agent-controlled environment is forwarded.
 */
const FILE_NOT_FOUND = "ENOENT";
const SANDBOX_IMAGE =
  "node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";

/** Restrict npm tarball sources before granting dependency preparation network access. */
export function validateDependencyLockfile(lockfileText: string): void {
  const lockfile = JSON.parse(lockfileText) as {
    lockfileVersion?: number;
    packages?: Record<
      string,
      { resolved?: string; integrity?: string; link?: boolean }
    >;
  };
  assert.equal(lockfile.lockfileVersion, 3, "Unsupported npm lockfile version");
  assert.ok(lockfile.packages, "Missing npm lockfile packages");
  for (const [name, entry] of Object.entries(lockfile.packages ?? {})) {
    if (name === "") continue;
    assert.equal(entry.link, undefined, "Linked dependencies are not allowed");
    assert.ok(entry.resolved, "Dependency must have a resolved registry URL");
    const url = new URL(entry.resolved ?? "");
    assert.equal(url.protocol, "https:", "Dependency URL must use HTTPS");
    assert.equal(url.hostname, "registry.npmjs.org", "Unapproved npm registry");
    assert.equal(url.port, "", "Nonstandard registry port");
    assert.equal(url.username, "", "Registry credentials are not allowed");
    assert.equal(url.password, "", "Registry credentials are not allowed");
    assert.ok(
      entry.integrity?.startsWith("sha512-"),
      "Missing SHA-512 integrity",
    );
  }
}

/** Open only regular, bounded files, without following links to the host. */
export async function readDependencyManifest(path: string): Promise<string> {
  const maxBytes = 16 * 1024 * 1024;
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await file.stat();
    assert.ok(metadata.isFile(), "Dependency input must be a regular file");
    assert.equal(
      metadata.nlink,
      1,
      "Hard-linked dependency input is not allowed",
    );
    assert.ok(metadata.size <= maxBytes, "Dependency input exceeds size limit");
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    assert.ok(offset <= maxBytes, "Dependency input exceeds size limit");
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await file.close();
  }
}

/** Only ordinary registry ranges/tags in the root manifest. No alternate installers or workspace links. */
const AirPackage = "@air/delivery-core";
const AirLockEntry = "node_modules/" + AirPackage;
const AirRelease =
  /^https:\/\/github\.com\/maka-raka\/air\/releases\/download\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/air-delivery-core-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/;

type DependencyFiles = Readonly<{ manifest: string; lockfile: string | null }>;

function pinnedAirRelease(spec: unknown): string | null {
  if (typeof spec !== "string") return null;
  const match = AirRelease.exec(spec);
  return match && match[1] === match[2] ? spec : null;
}

/**
 * The project's own pin of AIR, as install.md sets it, is left out of the
 * sandbox install: the check does not need AIR, and the sandbox installs
 * only from the npm registry. It is removed only when the manifest pins an
 * attested AIR release tarball and the lockfile resolves exactly that URL
 * with a sha512 integrity. Any other non-registry source is still refused.
 */
export function withoutPinnedAir(files: DependencyFiles): DependencyFiles {
  const manifest = JSON.parse(files.manifest) as {
    devDependencies?: Record<string, unknown>;
  };
  const spec = pinnedAirRelease(manifest.devDependencies?.[AirPackage]);
  if (!spec || files.lockfile === null) return files;
  const lockfile = JSON.parse(files.lockfile) as {
    packages?: Record<
      string,
      { resolved?: string; integrity?: string; devDependencies?: object }
    >;
  };
  const entry = lockfile.packages?.[AirLockEntry];
  if (entry?.resolved !== spec || !entry.integrity?.startsWith("sha512-"))
    return files;
  const root = lockfile.packages?.[""]?.devDependencies as
    Record<string, unknown> | undefined;
  if (root?.[AirPackage] !== spec) return files;
  delete manifest.devDependencies?.[AirPackage];
  delete root[AirPackage];
  for (const name of Object.keys(lockfile.packages ?? {}))
    if (name === AirLockEntry || name.startsWith(AirLockEntry + "/"))
      delete lockfile.packages?.[name];
  return {
    manifest: JSON.stringify(manifest),
    lockfile: JSON.stringify(lockfile),
  };
}

export function validateDependencyManifest(text: string): boolean {
  const manifest = JSON.parse(text) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    overrides?: unknown;
    workspaces?: unknown;
  };
  assert.equal(
    manifest.overrides,
    undefined,
    "Dependency overrides are not supported in the sandbox",
  );
  assert.equal(
    manifest.workspaces,
    undefined,
    "Workspaces are not supported in the sandbox",
  );
  const specs = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ].flatMap((group) => Object.values(group ?? {}));
  for (const spec of specs) {
    assert.ok(
      typeof spec === "string" && /^[0-9A-Za-z.*^~<>=| +_-]+$/.test(spec),
      "Only registry dependency ranges are allowed",
    );
  }
  return specs.length > 0;
}

async function prepareDependencies(
  cwd: string,
  controlDir: string,
  volumeName: string,
  preparationName: string,
  timeoutMs: number,
): Promise<boolean> {
  const manifestPath = join(cwd, "package.json");
  const manifestText = await readDependencyManifest(manifestPath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === FILE_NOT_FOUND) return "{}";
      throw error;
    },
  );
  const lockfilePath = join(cwd, "package-lock.json");
  const projectLockfile = await readDependencyManifest(lockfilePath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === FILE_NOT_FOUND) return null;
      throw error;
    },
  );
  const files = withoutPinnedAir({
    manifest: manifestText,
    lockfile: projectLockfile,
  });
  if (!validateDependencyManifest(files.manifest)) return false;

  const manifestsDir = join(controlDir, "manifests");
  await mkdir(manifestsDir, { mode: 0o700 });
  await writeFile(join(manifestsDir, "package.json"), files.manifest, {
    mode: 0o644,
  });
  // Missing lockfiles fail closed. Never copy a project-controlled .npmrc.
  if (files.lockfile === null) throw new Error("Missing npm lockfile");
  validateDependencyLockfile(files.lockfile);
  await writeFile(join(manifestsDir, "package-lock.json"), files.lockfile, {
    mode: 0o644,
  });
  const egress = readEgressSettings(
    process.env.AIR_SANDBOX_EGRESS_NETWORK ?? "",
    process.env.AIR_SANDBOX_EGRESS_PROXY ?? "",
  );
  await requireInternalNetwork(
    egress,
    { PATH: process.env.PATH },
    EgressProfile.Registry,
  );
  await execFileAsync("docker", ["volume", "create", volumeName], {
    timeout: 15000,
    env: { PATH: process.env.PATH },
  });
  await execFileAsync(
    "docker",
    [
      "run",
      "--rm",
      "--name",
      preparationName,
      "--pull",
      "never",
      "--network",
      egress.egressNetwork,
      "--dns",
      "127.0.0.1",
      "--env",
      "HTTPS_PROXY=" + egress.egressProxy,
      "--env",
      "HTTP_PROXY=" + egress.egressProxy,
      "--env",
      "npm_config_https_proxy=" + egress.egressProxy,
      "--env",
      "npm_config_proxy=" + egress.egressProxy,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "1g",
      "--cpus",
      "2",
      "--workdir",
      "/deps",
      "--tmpfs",
      "/deps:rw,nosuid,nodev,size=64m",
      "--mount",
      "type=bind,source=" +
        join(manifestsDir, "package.json") +
        ",target=/deps/package.json,readonly",
      "--mount",
      "type=bind,source=" +
        join(manifestsDir, "package-lock.json") +
        ",target=/deps/package-lock.json,readonly",
      "--mount",
      "type=volume,source=" + volumeName + ",target=/deps/node_modules",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=128m",
      "--env",
      "HOME=/tmp",
      "--env",
      "npm_config_cache=/tmp/npm-cache",
      "--env",
      "npm_config_userconfig=/dev/null",
      "--env",
      "npm_config_registry=https://registry.npmjs.org/",
      SANDBOX_IMAGE,
      "npm",
      "ci",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ],
    {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH },
    },
  );
  return true;
}

type DockerRunner = (args: string[]) => Promise<string>;

const runDocker: DockerRunner = async (args) =>
  (
    await execFileAsync("docker", args, {
      timeout: 15000,
      env: { PATH: process.env.PATH },
    })
  ).stdout;

const CLEANUP_REJECTED = "rejected";

/** Confirm absence with the daemon, even when removal reports success. */
export class DockerSandboxCleanup {
  constructor(private readonly run: DockerRunner = runDocker) {}

  async execute(
    containerName: string,
    preparationName: string,
    volumeName: string,
  ): Promise<void> {
    const containers = await Promise.allSettled([
      this.removeContainer(containerName),
      this.removeContainer(preparationName),
    ]);
    const volume = await Promise.allSettled([this.removeVolume(volumeName)]);
    const failures = [...containers, ...volume].flatMap((result) =>
      result.status === CLEANUP_REJECTED ? [result.reason] : [],
    );
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Sandbox cleanup could not be verified",
      );
  }

  private async removeContainer(name: string): Promise<void> {
    await this.removeAndVerifyAbsent(
      ["rm", "--force", name],
      ["ps", "--all", "--format", "{{.Names}}", "--filter", "name=" + name],
      name,
    );
  }

  private async removeVolume(name: string): Promise<void> {
    await this.removeAndVerifyAbsent(
      ["volume", "rm", "--force", name],
      ["volume", "ls", "--format", "{{.Name}}", "--filter", "name=" + name],
      name,
    );
  }

  private async removeAndVerifyAbsent(
    removeArgs: string[],
    listArgs: string[],
    name: string,
  ): Promise<void> {
    // A missing resource is normal after --rm; an unavailable daemon is not.
    await this.run(removeArgs).catch(() => undefined);
    const names = await this.run(listArgs);
    assert.ok(
      !names.split("\n").some((entry) => entry.trim() === name),
      "Sandbox resource still exists: " + name,
    );
  }
}

export const spawnSandboxShell: ShellRunner = async (command, options) => {
  const image = SANDBOX_IMAGE;
  const controlDir = await mkdtemp(join(tmpdir(), "air-sandbox-"));
  const cidFile = join(controlDir, "container.id");
  const containerName = "air-check-" + controlDir.split("/").at(-1);
  const volumeName = containerName + "-deps";
  const preparationName = containerName + "-prepare";
  const log = await open(options.logPath, "w", 0o600);
  const args = [
    "run",
    "--rm",
    "--cidfile",
    cidFile,
    "--name",
    containerName,
    "--pull",
    "never",
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    "--memory",
    "1g",
    "--cpus",
    "2",
    "--user",
    String(process.getuid?.() || 65534) +
      ":" +
      String(process.getgid?.() || 65534),
    "--workdir",
    "/workspace",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=128m",
    "--mount",
    "type=bind,source=" + options.cwd + ",target=/workspace,readonly",
    "--env",
    "HOME=/tmp",
    "--env",
    "PATH=/usr/local/bin:/usr/bin:/bin",
    image,
    "/bin/sh",
    "-c",
    command,
  ];
  try {
    const prepared = await prepareDependencies(
      options.cwd,
      controlDir,
      volumeName,
      preparationName,
      options.timeoutMs,
    );
    if (prepared) {
      args.splice(
        args.indexOf(image),
        0,
        "--mount",
        "type=volume,source=" +
          volumeName +
          ",target=/workspace/node_modules,readonly",
      );
    }
    return await new Promise<ShellExit>((resolve, reject) => {
      const child = spawn("docker", args, {
        env: { PATH: process.env.PATH },
        stdio: ["ignore", log.fd, log.fd],
      });
      let stopped = false;
      const timer = setTimeout(() => {
        stopped = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: stopped ? null : code });
      });
    });
  } finally {
    try {
      // Docker CLI termination does not guarantee container termination.
      // Both containers have deterministic names so they can be removed
      // even if Docker never writes a cidfile.
      await new DockerSandboxCleanup().execute(
        containerName,
        preparationName,
        volumeName,
      );
    } finally {
      await log.close();
      await rm(controlDir, { recursive: true, force: true });
    }
  }
};

export type WorktreeCheckOptions = Readonly<{
  /** The project's own checkout; the check never runs in it. */
  repositoryRoot: string;
  remote: string;
  command: string;
  timeoutMs: number;
  /** One `<sha>.log` per run. */
  logDir: string;
}>;

/**
 * Runs the project check on a detached worktree of the exact commit, in a
 * temporary directory, without AIR's secrets in its environment. Git runs
 * without them too, and without hooks, which it would otherwise take from
 * the project checkout and run with the operator's token in reach.
 *
 * Default checks execute inside a fail-closed, unprivileged Docker sandbox.
 */
export class WorktreeCheckRunner implements CheckRunnerPort {
  constructor(
    private readonly options: WorktreeCheckOptions,
    private readonly gitRunner: GitRunner = execGit,
    private readonly shell: ShellRunner = spawnSandboxShell,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => number = Date.now,
  ) {}

  async run(sha: string): Promise<CheckRun> {
    const { repositoryRoot: root, remote } = this.options;
    await this.git(["-C", root, "fetch", "--no-tags", "-q", remote, sha]);
    await mkdir(this.options.logDir, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(tmpdir(), "air-check-"));
    const logPath = join(this.options.logDir, `${sha}.log`);
    try {
      await this.git([
        "-C",
        root,
        "worktree",
        "add",
        "-q",
        "--detach",
        dir,
        sha,
      ]);
      const started = this.now();
      const { exitCode } = await this.shell(this.options.command, {
        cwd: dir,
        env: checkEnvironment(this.env),
        timeoutMs: this.options.timeoutMs,
        logPath,
      });
      return {
        passed: exitCode === 0,
        exitCode,
        durationMs: this.now() - started,
        logPath,
      };
    } finally {
      await this.git(["-C", root, "worktree", "remove", "--force", dir]).catch(
        () => undefined,
      );
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Git sees neither AIR's secrets nor code from the project checkout. */
  private git(args: readonly string[]): Promise<string> {
    return this.gitRunner(
      [...NO_REPOSITORY_CODE, ...args],
      checkEnvironment(this.env),
    );
  }
}
