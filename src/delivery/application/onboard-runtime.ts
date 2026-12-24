import type { RuntimeLock } from "./setup-runtime.js";

export const OnboardingMode = {
  Prepare: "--prepare",
  Check: "--check",
} as const;
export type OnboardingMode =
  (typeof OnboardingMode)[keyof typeof OnboardingMode];

export const OnboardingOutcome = {
  TargetBlocked: "target-blocked",
  ReleaseBlocked: "release-blocked",
  ScaffoldBlocked: "scaffold-blocked",
  Configure: "configure",
  CheckBlocked: "check-blocked",
  CheckPassed: "check-passed",
} as const;
export type OnboardingOutcome =
  (typeof OnboardingOutcome)[keyof typeof OnboardingOutcome];

export type OnboardingInput = Readonly<{
  path: string;
  commit: string;
  directory: string;
}>;

export interface RuntimeOnboardingPort {
  checkTarget(directory: string): Promise<void>;
  prepareRelease(input: OnboardingInput): Promise<RuntimeLock>;
  prepareRoles(directory: string, repository: string): Promise<void>;
  check(input: OnboardingInput): Promise<void>;
}

/** Guided preparation only. Never treats local checks as admission evidence. */
export class OnboardRuntime {
  constructor(private readonly ports: RuntimeOnboardingPort) {}

  async run(
    mode: OnboardingMode,
    input: OnboardingInput,
  ): Promise<OnboardingOutcome> {
    if (mode === OnboardingMode.Check) return this.check(input);
    if (mode === OnboardingMode.Prepare) return this.prepare(input);
    throw new Error("Unknown onboarding mode");
  }

  private async prepare(input: OnboardingInput): Promise<OnboardingOutcome> {
    try {
      await this.ports.checkTarget(input.directory);
    } catch {
      return OnboardingOutcome.TargetBlocked;
    }
    let lock: RuntimeLock;
    try {
      lock = await this.ports.prepareRelease(input);
    } catch {
      return OnboardingOutcome.ReleaseBlocked;
    }
    try {
      // Derive roles from the exact project in the verified saved lock,
      // not a second independent or caller-supplied repository hint.
      await this.ports.prepareRoles(input.directory, lock.project.repository);
      return OnboardingOutcome.Configure;
    } catch {
      return OnboardingOutcome.ScaffoldBlocked;
    }
  }

  private async check(input: OnboardingInput): Promise<OnboardingOutcome> {
    try {
      await this.ports.check(input);
      return OnboardingOutcome.CheckPassed;
    } catch {
      return OnboardingOutcome.CheckBlocked;
    }
  }
}
