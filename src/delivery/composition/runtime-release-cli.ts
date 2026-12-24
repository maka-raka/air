import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { PrepareRuntimeRoles } from "../application/prepare-runtime-roles.js";
import { RuntimeRoleScaffold } from "../adapters/local/runtime-role-scaffold.js";
import { LocalRuntimeProjectStore } from "../adapters/local/runtime-project-store.js";
import { BrokerComposePlan } from "../adapters/local/broker-compose-plan.js";
import { PlanRuntime } from "../application/plan-runtime.js";
import { SetupRuntime } from "../application/setup-runtime.js";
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
  const release = await releaseVerifier().run(
    path,
    await installedVersion(),
    commit,
  );
  return `Verified ${release.release} (${release.commit})\nRuntime: ${release.runtime}\nAgent: ${release.agent}\nNo containers started.`;
}

async function installedVersion(): Promise<string> {
  const pkg = JSON.parse(
    await readFile(
      new URL("../../../../package.json", import.meta.url),
      "utf8",
    ),
  ) as { version: string };
  return pkg.version;
}

function releaseVerifier(): VerifyRuntimeRelease {
  return new VerifyRuntimeRelease(new RuntimeAttestation(), Images);
}

const SetupUsage = "Usage: air setup <manifest-file> <approved-commit-sha>";
const RolesFlag = "--roles";
const RolesUsage = "Usage: air setup --roles <absolute-new-role-directory>";

export function readRoleSetupArgs(args: readonly string[]): string {
  const [flag, directory, ...rest] = args;
  if (flag !== RolesFlag || rest.length !== 0) throw new Error(RolesUsage);
  if (!directory || !isAbsolute(directory)) throw new Error(RolesUsage);
  if (resolve(directory) !== directory) throw new Error(RolesUsage);
  return directory;
}

async function setupRoles(args: readonly string[]): Promise<string> {
  const directory = readRoleSetupArgs(args);
  const checkout = process.cwd();
  await new PrepareRuntimeRoles(
    new LocalRuntimeProjectStore(checkout),
    new RuntimeRoleScaffold(checkout),
  ).run(directory);
  return "Private role templates and state directories created. Fill the empty required values with separately scoped credentials and reviewed settings. No credentials generated, copied or printed; no services started.";
}

export async function setupRuntime(args: readonly string[]): Promise<string> {
  if (args.includes(RolesFlag)) return setupRoles(args);
  const [path, commit, ...rest] = args;
  if (!path || !commit) throw new Error(SetupUsage);
  if (rest.length > 0) throw new Error(SetupUsage);
  const { result } = await prepareRuntimeRelease(path, commit);
  return `Runtime lock ${result}: .air/runtime.json\nNo credentials written or containers started. Host preflight still required.`;
}

/** Returns the exact lock whose verified bytes were saved or matched. */
export async function prepareRuntimeRelease(path: string, commit: string) {
  return new SetupRuntime(
    releaseVerifier(),
    new LocalRuntimeProjectStore(process.cwd()),
  ).prepare(path, await installedVersion(), commit);
}

const Plan = "plan";
const PlanUsage =
  "Usage: air docker plan <manifest-file> <approved-commit-sha>";

export async function dockerRuntimeCommand(
  args: readonly string[],
): Promise<string> {
  if (args[0] !== Plan) return verifyRuntimeRelease(args);
  const [, path, commit, ...rest] = args;
  if (!path || !commit) throw new Error(PlanUsage);
  if (rest.length > 0) throw new Error(PlanUsage);
  return new BrokerComposePlan().render(await planRuntimeRelease(path, commit));
}

export async function planRuntimeRelease(path: string, commit: string) {
  return new PlanRuntime(
    releaseVerifier(),
    new LocalRuntimeProjectStore(process.cwd()),
  ).run(path, await installedVersion(), commit);
}
