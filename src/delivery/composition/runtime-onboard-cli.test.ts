import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OnboardingMode,
  OnboardingOutcome,
} from "../application/onboard-runtime.js";
import {
  readOnboardingArgs,
  renderOnboarding,
  runRuntimeOnboard,
} from "./runtime-onboard-cli.js";

const commit = "a".repeat(40);

test("onboarding requires an explicit mode, independent exact SHA and canonical absolute path", async () => {
  for (const args of [
    [],
    ["--prepare", "manifest", "main", "/roles"],
    ["--prepare", "manifest", commit, "roles"],
    ["--prepare", "manifest", commit, "/foo/../roles"],
    ["--check", "manifest", commit, "/roles", "--host-accepted"],
    ["--start", "manifest", commit, "/roles"],
  ])
    await assert.rejects(runRuntimeOnboard(args), /Usage: air onboard/);
  assert.deepEqual(
    readOnboardingArgs(["--prepare", "manifest", commit, "/roles"]),
    {
      mode: OnboardingMode.Prepare,
      input: { path: "manifest", commit, directory: "/roles" },
    },
  );
});

test("render identifies partial state and never presents preflight as authorization", () => {
  for (const outcome of Object.values(OnboardingOutcome)) {
    const result = renderOnboarding(outcome);
    assert.equal(
      result.failed,
      ![OnboardingOutcome.Configure, OnboardingOutcome.CheckPassed].some(
        (item) => item === outcome,
      ),
    );
    assert.match(result.text, /No services started/);
  }
  assert.match(
    renderOnboarding(OnboardingOutcome.ScaffoldBlocked).text,
    /verified project lock was prepared/,
  );
  assert.match(
    renderOnboarding(OnboardingOutcome.CheckPassed).text,
    /not admission/,
  );
  assert.match(
    renderOnboarding(OnboardingOutcome.Configure).text,
    /Fill empty required fields/,
  );
});
