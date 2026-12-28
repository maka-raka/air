import { realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { RuntimeControl } from "../application/runtime-control.js";
import { RuntimeControlChannel } from "../adapters/local/runtime-control-channel.js";
import { RunManagedRuntime } from "../application/run-managed-runtime.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { FileRuntimeOwnership } from "../adapters/local/file-runtime-ownership.js";
import { RuntimePilotPaths } from "../adapters/local/runtime-pilot-paths.js";
import {
  ContainedRuntimeProject,
  type PreparedProject,
} from "./contained-runtime-project.js";
import { RuntimePilotAdmission } from "./runtime-pilot-admission.js";
import { DockerRuntimeInventory } from "../adapters/local/docker-runtime-inventory.js";
import { CheckRuntimeStart } from "../application/check-runtime-start.js";
import { ManagedBrokerSession } from "../adapters/local/managed-broker-session.js";
import { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";
import { planRuntimeRelease } from "./runtime-release-cli.js";
import { required } from "./config.js";

const Check = "--check";
const Usage =
  "Usage: air up --check <manifest-file> <approved-commit-sha> <role-env-directory>";
const Pilot = "--pilot";
const HostAccepted = "--host-accepted";
const PilotUsage =
  "Usage: air up --pilot <manifest-file> <approved-commit-sha> <role-env-directory> --host-accepted";
const Parent = "..";
const Commit = /^[a-f0-9]{40}$/;
// The supervisor's start order ends with the queue.
const LastRole = RuntimeRole.Queue;

export async function checkRuntimeUp(args: readonly string[]): Promise<string> {
  const [flag, path, commit, directory, ...rest] = args;
  if (flag !== Check || rest.length > 0) throw new Error(Usage);
  if (!path || !commit) throw new Error(Usage);
  if (!directory || !Commit.test(commit)) throw new Error(Usage);
  const roles = new RuntimeRoleEnvironments();
  const host = new ManagedBrokerSession();
  await new CheckRuntimeStart(
    planRuntimeRelease,
    (dir, repository) => roles.read(dir, process.cwd(), repository),
    async (lock, settings) => {
      const options = {
        ...settings,
        path: required(process.env, "PATH"),
        home: required(process.env, "HOME"),
      };
      await host.checkBoth(lock, options);
      await new DockerRuntimeInventory(options).requireEmpty();
    },
  ).run(path, commit, directory);
  return "Runtime preflight passed: release, local role configuration, images, agent egress and empty scoped container inventory. No services started; live repository identity, credentials, host acceptance and service health remain required.";
}

export function readPilotArgs(args: readonly string[]) {
  const [flag, path, commit, directory, acceptance, ...rest] = args;
  if (flag !== Pilot || acceptance !== HostAccepted)
    throw new Error(PilotUsage);
  if (rest.length !== 0 || !path) throw new Error(PilotUsage);
  if (!commit || !Commit.test(commit)) throw new Error(PilotUsage);
  if (!directory || !isAbsolute(directory)) throw new Error(PilotUsage);
  return { path, commit, directory };
}

type Snapshot = Awaited<ReturnType<RuntimeRoleEnvironments["snapshot"]>>;

function within(root: string, path: string): boolean {
  const from = relative(root, path);
  return from !== Parent && !from.startsWith(Parent + sep);
}

export async function readPilotHost() {
  const checkout = await realpath(process.cwd());
  const home = await realpath(userInfo().homedir);
  if ((await realpath(required(process.env, "HOME"))) !== home)
    throw new Error("Pilot requires the operator's real home");
  if (within(checkout, home))
    throw new Error("Checkout must not contain ownership registry");
  const hostPath = required(process.env, "PATH");
  for (const entry of hostPath.split(":")) {
    if (!isAbsolute(entry) || within(checkout, await realpath(entry)))
      throw new Error(
        "Pilot requires a trusted absolute PATH outside target checkout",
      );
  }
  return { checkout, home, path: hostPath };
}

/** Foreground only, from a reviewed installed artifact, never an agent
 * checkout. The five roles run as one contained Compose project (ADR-0018). */
export async function startRuntimePilot(
  args: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  const { path, commit, directory } = readPilotArgs(args);
  const { checkout, home, path: hostPath } = await readPilotHost();
  const manifest = resolve(checkout, path);
  const lock = await planRuntimeRelease(manifest, commit);
  const snapshot = await new RuntimeRoleEnvironments().snapshot(
    directory,
    checkout,
    lock.project.repository,
  );
  const host = { path: hostPath, home };
  const settings = { ...snapshot.settings, ...host };
  const inventory = new DockerRuntimeInventory(settings);
  const contained = new ContainedRuntimeProject(lock, snapshot, settings);
  const ownership = new FileRuntimeOwnership(home, settings.repositoryId);
  const controller = new AbortController();
  const state = new RuntimeControl(() => controller.abort());
  const stop = () => {
    state.stopping();
    controller.abort();
  };
  const channel = new RuntimeControlChannel(
    ownership.controlPath(),
    settings.repositoryId,
    checkout,
  );
  let project: PreparedProject | undefined;
  const removeStaged = async () => {
    await project?.remove();
  };
  const managed = new RunManagedRuntime(
    {
      acquire: async () => {
        const lease = await ownership.acquire();
        try {
          await channel.open(state);
        } catch {
          await lease.release();
          throw new Error("Private runtime control unavailable");
        }
        return {
          release: async () => {
            await channel.close();
            // Staged secrets never outlive the supervisor's ownership.
            await removeStaged();
            await lease.release();
          },
        };
      },
    },
    {
      verify: async () => {
        const verified = await planRuntimeRelease(manifest, commit);
        if (JSON.stringify(verified) !== JSON.stringify(lock))
          throw new Error("Runtime release changed before admission");
        await new ManagedBrokerSession().checkBoth(lock, settings);
        await new RuntimePilotAdmission(snapshot).verify();
        project = await contained.prepare(
          ownership.stagingDirectory(),
          inventory,
        );
      },
    },
    {
      requireEmpty: async () => {
        try {
          await inventory.requireEmpty();
        } catch (error) {
          await removeStaged();
          throw error;
        }
      },
      // The contained queue seals command provisioning on its clean stop.
      waitForDrain: () => inventory.waitForDrain(),
    },
    {
      start: (role) => {
        if (!project) throw new Error("Contained runtime project unprepared");
        const service = state.track(role, project.lifecycle.start(role));
        return {
          ready: service.ready.then(async () => {
            console.log(`AIR ${role}: ready`);
            // Every role has read its secrets once the last one is ready.
            if (role === LastRole) await removeStaged();
          }),
          exited: service.exited,
          stop: () => service.stop(),
        };
      },
    },
  );
  console.log(
    "AIR private pilot: verifying admission; Ctrl+C requests graceful shutdown.",
  );
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    await managed.run(controller.signal);
  } finally {
    // Failed/ambiguous shutdown retains ownership and surviving roles,
    // but must not advertise a live supervisor after run() returns.
    signal.removeEventListener("abort", stop);
    await removeStaged();
    await channel.close();
  }
  return "AIR pilot stopped cleanly; no containers, volumes or persistent state removed.";
}

export async function verifyPilotPaths(
  snapshot: Snapshot,
  checkout: string,
): Promise<void> {
  const poller = snapshot.environment(RuntimeRole.Poller);
  const push = snapshot.environment(RuntimeRole.Push);
  const command = snapshot.environment(RuntimeRole.Command);
  await new RuntimePilotPaths(checkout).verify(
    [
      required(poller, "AIR_STATE_DIR"),
      required(poller, "AIR_LAUNCH_DIR"),
      required(push, "AIR_PUSH_INGRESS_DIR"),
      required(push, "AIR_PUSH_QUARANTINE_DIR"),
      required(push, "AIR_PUSH_APPROVAL_DIR"),
    ],
    [
      required(push, "AIR_PUSH_SOCKET_DIR"),
      required(command, "AIR_COMMAND_SOCKET_ROOT"),
      required(command, "AIR_COMMAND_CONTROL_DIR"),
    ],
    [
      required(poller, "AIR_AUDIT_LOG"),
      required(command, "AIR_AUDIT_LOG"),
      required(poller, "AIR_LITE_INTEGRITY_FILE"),
    ],
  );
}

export async function runRuntimeUp(args: readonly string[]): Promise<string> {
  if (args[0] !== Pilot) return checkRuntimeUp(args);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await startRuntimePilot(args, controller.signal);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
