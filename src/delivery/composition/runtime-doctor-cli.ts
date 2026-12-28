import { isAbsolute } from "node:path";
import {
  DiagnoseRuntime,
  RuntimeCheck,
  RuntimeCheckStatus,
  type RuntimeFinding,
} from "../application/diagnose-runtime.js";
import { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";
import { ManagedBrokerSession } from "../adapters/local/managed-broker-session.js";
import { DockerRuntimeInventory } from "../adapters/local/docker-runtime-inventory.js";
import { planRuntimeRelease } from "./runtime-release-cli.js";
import { readPilotHost } from "./runtime-up-cli.js";
import {
  requireEngineSocket,
  requireNoStagedSecrets,
} from "./contained-runtime-project.js";

export const RuntimeDoctorFlag = "--runtime";
const Usage =
  "Usage: air doctor --runtime <manifest-file> <approved-commit-sha> <role-env-directory>";
const Commit = /^[a-f0-9]{40}$/;

export function readRuntimeDoctorArgs(args: readonly string[]) {
  const [flag, path, commit, directory, ...rest] = args;
  if (flag !== RuntimeDoctorFlag || rest.length !== 0) throw new Error(Usage);
  if (!path || !commit) throw new Error(Usage);
  if (!Commit.test(commit) || !directory) throw new Error(Usage);
  if (!isAbsolute(directory)) throw new Error(Usage);
  return { path, commit, directory };
}

const Advice: Readonly<Record<RuntimeCheck, string>> = {
  [RuntimeCheck.Host]:
    "Use the canonical operator home and a clean absolute PATH outside the checkout. Review the installed CLI.",
  [RuntimeCheck.Release]:
    "Check the approved SHA, gh authentication, verified manifest, installed CLI version, origin and existing setup lock.",
  [RuntimeCheck.Roles]:
    "Check the five separate owned 0600 role files in an external 0700 directory; verify required variables and shared settings.",
  [RuntimeCheck.State]:
    "Check that the private ~/.air-managed-runtime root is owned and 0700, and remove any air-secrets-* directory left by a run that did not stop cleanly.",
  [RuntimeCheck.Images]:
    "Check the explicit local Docker daemon, both approved image digests, the configured isolated agent egress network and that the engine socket is reachable from the runtime image.",
  [RuntimeCheck.Inventory]:
    "Inspect the selected daemon for retained repository-scoped containers or unavailable inventory; reconcile manually.",
};

export function renderRuntimeDoctor(findings: readonly RuntimeFinding[]) {
  const failed = findings.some(
    ({ status }) => status !== RuntimeCheckStatus.Pass,
  );
  const lines = findings.map(({ check, status }) =>
    status === RuntimeCheckStatus.Fail
      ? status + " " + check + ": " + Advice[check]
      : status + " " + check,
  );
  return {
    failed,
    text: [
      ...lines,
      "",
      failed
        ? "Runtime diagnostics blocked."
        : "Local runtime diagnostics passed.",
      "No services started. Live repository identity, role permissions, integrity, ownership, host acceptance and service health still require admission.",
    ].join("\n"),
  };
}

export async function runRuntimeDoctor(args: readonly string[]) {
  const input = readRuntimeDoctorArgs(args);
  const roles = new RuntimeRoleEnvironments();
  const session = new ManagedBrokerSession();
  type Host = Awaited<ReturnType<typeof readPilotHost>>;
  type Snapshot = Awaited<ReturnType<RuntimeRoleEnvironments["snapshot"]>>;
  const diagnose = new DiagnoseRuntime<Host, Snapshot>({
    host: readPilotHost,
    release: ({ path, commit }) => planRuntimeRelease(path, commit),
    roles: ({ directory }, lock, host) =>
      roles.snapshot(directory, host.checkout, lock.project.repository),
    state: (snapshot, host) =>
      requireNoStagedSecrets(host.home, snapshot.settings.repositoryId),
    images: async (lock, snapshot, host) => {
      const options = {
        ...snapshot.settings,
        path: host.path,
        home: host.home,
      };
      await session.checkBoth(lock, options);
      await requireEngineSocket(lock, options);
    },
    inventory: (snapshot, host) =>
      new DockerRuntimeInventory({
        ...snapshot.settings,
        path: host.path,
        home: host.home,
      }).requireEmpty(),
  });
  return renderRuntimeDoctor(await diagnose.run(input));
}
