import { isAbsolute, resolve } from "node:path";
import {
  OnboardRuntime,
  OnboardingMode,
  OnboardingOutcome,
} from "../application/onboard-runtime.js";
import { RuntimeRoleScaffold } from "../adapters/local/runtime-role-scaffold.js";
import { prepareRuntimeRelease } from "./runtime-release-cli.js";
import { checkRuntimeUp } from "./runtime-up-cli.js";

const Usage =
  "Usage: air onboard <--prepare|--check> <manifest-file> <approved-commit-sha> <absolute-role-directory>";
const Commit = /^[a-f0-9]{40}$/;

export function readOnboardingArgs(args: readonly string[]) {
  const [flag, path, commit, directory, ...rest] = args;
  const mode = Object.values(OnboardingMode).find((item) => item === flag);
  if (!mode || rest.length !== 0) throw new Error(Usage);
  if (!path || !commit) throw new Error(Usage);
  if (!Commit.test(commit) || !directory) throw new Error(Usage);
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    throw new Error(Usage);
  return { mode, input: { path, commit, directory } };
}

const Messages: Readonly<Record<OnboardingOutcome, string>> = {
  [OnboardingOutcome.TargetBlocked]:
    "Preparation blocked: choose a new canonical role directory with an owned safe parent outside the checkout. Existing trees are never overwritten. Use --check for an already configured runtime.",
  [OnboardingOutcome.ReleaseBlocked]:
    "Preparation blocked: release verification or project lock failed. Check the independently approved SHA, manifest, installed CLI, origin and .air/runtime.json. Inspect any retained lock without replacing it.",
  [OnboardingOutcome.ScaffoldBlocked]:
    "The verified project lock was prepared, but role scaffolding did not complete. Inspect the retained private directory manually; never overwrite an existing or partial root.",
  [OnboardingOutcome.Configure]:
    "Verified project lock and private role templates prepared. The push approver key pair was generated: its private key stays in push-approver.env on this host only, its public key is in push.env. Fill empty required fields using independently scoped test-only credentials; choose one model credential, reviewed baseline, explicit Docker socket and isolated egress. Prepare the approved local image digests. Then run air onboard --check with the same arguments.",
  [OnboardingOutcome.CheckBlocked]:
    "Read-only preflight blocked. Inspect release/lock, private role files, local image digests, agent egress and scoped container inventory. For detailed diagnostics use the managed doctor when available. Do not start the pilot.",
  [OnboardingOutcome.CheckPassed]:
    "Read-only startup preflight passed. This is not admission: trusted state paths, ownership, live identity/permissions, signed integrity and actual host acceptance still require verification. Only after independent host acceptance use air up --pilot with the same arguments and explicit --host-accepted.",
};

export function renderOnboarding(outcome: OnboardingOutcome) {
  const passed =
    outcome === OnboardingOutcome.Configure ||
    outcome === OnboardingOutcome.CheckPassed;
  return {
    failed: !passed,
    text:
      outcome +
      "\n" +
      Messages[outcome] +
      "\nNo services started; no live role credentials generated or printed.",
  };
}

export async function runRuntimeOnboard(args: readonly string[]) {
  const { mode, input } = readOnboardingArgs(args);
  const scaffold = new RuntimeRoleScaffold(process.cwd());
  const onboard = new OnboardRuntime({
    checkTarget: (directory) => scaffold.checkFresh(directory),
    prepareRelease: async ({ path, commit }) =>
      (await prepareRuntimeRelease(path, commit)).lock,
    prepareRoles: (directory, repository) =>
      scaffold.create(directory, repository),
    check: async ({ path, commit, directory }) => {
      await checkRuntimeUp(["--check", path, commit, directory]);
    },
  });
  return renderOnboarding(await onboard.run(mode, input));
}
