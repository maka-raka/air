import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OnboardRuntime,
  OnboardingMode,
  OnboardingOutcome,
  type RuntimeOnboardingPort,
} from "./onboard-runtime.js";
import type { RuntimeLock } from "./setup-runtime.js";

const input = {
  path: "manifest",
  commit: "a".repeat(40),
  directory: "/private/new",
};
const lock: RuntimeLock = {
  schemaVersion: 1,
  project: { name: "air-test", repository: "fixture/project" },
  release: {
    release: "v1.2.3",
    commit: input.commit,
    runtime: "runtime",
    agent: "agent",
  },
};
const Step = {
  Target: "target",
  Release: "release",
  Roles: "roles",
  Check: "check",
} as const;

function fixture(failure?: (typeof Step)[keyof typeof Step]) {
  const calls: unknown[] = [];
  const observe = (
    step: (typeof Step)[keyof typeof Step],
    ...args: unknown[]
  ) => {
    calls.push([step, ...args]);
    if (step === failure) throw new Error("synthetic private detail");
  };
  const ports: RuntimeOnboardingPort = {
    checkTarget: async (directory) => observe(Step.Target, directory),
    prepareRelease: async (args) => {
      observe(Step.Release, args);
      return lock;
    },
    prepareRoles: async (directory, repository) =>
      observe(Step.Roles, directory, repository),
    check: async (args) => observe(Step.Check, args),
  };
  return { onboard: new OnboardRuntime(ports), calls };
}

test("prepare checks a fresh target, verifies release and binds the scaffold to the exact project", async () => {
  const { onboard, calls } = fixture();
  assert.equal(
    await onboard.run(OnboardingMode.Prepare, input),
    OnboardingOutcome.Configure,
  );
  assert.deepEqual(calls, [
    [Step.Target, input.directory],
    [Step.Release, input],
    [Step.Roles, input.directory, lock.project.repository],
  ]);
});

test("blocked preparation skips all subsequent stages and reports a fixed outcome", async () => {
  const steps = [
    [Step.Target, OnboardingOutcome.TargetBlocked, 1],
    [Step.Release, OnboardingOutcome.ReleaseBlocked, 2],
    [Step.Roles, OnboardingOutcome.ScaffoldBlocked, 3],
  ] as const;
  for (const [step, outcome, count] of steps) {
    const { onboard, calls } = fixture(step);
    assert.equal(await onboard.run(OnboardingMode.Prepare, input), outcome);
    assert.equal(calls.length, count);
  }
});

test("check is read-only and cannot trigger setup or scaffolding", async () => {
  const good = fixture();
  const bad = fixture(Step.Check);
  assert.equal(
    await good.onboard.run(OnboardingMode.Check, input),
    OnboardingOutcome.CheckPassed,
  );
  assert.equal(
    await bad.onboard.run(OnboardingMode.Check, input),
    OnboardingOutcome.CheckBlocked,
  );
  for (const item of [good, bad])
    assert.deepEqual(item.calls, [[Step.Check, input]]);
});
