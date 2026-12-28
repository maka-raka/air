import type { RuntimeLock } from "./setup-runtime.js";

export const RuntimeCheck = {
  Host: "host-environment",
  Release: "release-and-project-lock",
  Roles: "role-configuration",
  State: "staged-secrets",
  Images: "images-egress-and-engine",
  Inventory: "container-inventory",
} as const;
export type RuntimeCheck = (typeof RuntimeCheck)[keyof typeof RuntimeCheck];

export const RuntimeCheckStatus = {
  Pass: "pass",
  Fail: "fail",
  Skipped: "skipped",
} as const;
export type RuntimeCheckStatus =
  (typeof RuntimeCheckStatus)[keyof typeof RuntimeCheckStatus];

export type RuntimeFinding = Readonly<{
  check: RuntimeCheck;
  status: RuntimeCheckStatus;
}>;
export type RuntimeDiagnosticInput = Readonly<{
  path: string;
  commit: string;
  directory: string;
}>;

export interface RuntimeDiagnosticPort<Host, Roles> {
  host(): Promise<Host>;
  release(input: RuntimeDiagnosticInput): Promise<RuntimeLock>;
  roles(
    input: RuntimeDiagnosticInput,
    lock: RuntimeLock,
    host: Host,
  ): Promise<Roles>;
  state(roles: Roles, host: Host): Promise<void>;
  images(lock: RuntimeLock, roles: Roles, host: Host): Promise<void>;
  inventory(roles: Roles, host: Host): Promise<void>;
}

type Attempt<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false }>;
const Checks = Object.values(RuntimeCheck);

/** Read-only diagnostics, not admission. Failures never expose adapter errors.
 * Dependent checks require verified prerequisites; independent local checks
 * still execute after a failed state/image check. */
export class DiagnoseRuntime<Host, Roles> {
  constructor(private readonly ports: RuntimeDiagnosticPort<Host, Roles>) {}

  async run(input: RuntimeDiagnosticInput): Promise<readonly RuntimeFinding[]> {
    const findings: RuntimeFinding[] = [];
    const host = await this.attempt(findings, RuntimeCheck.Host, () =>
      this.ports.host(),
    );
    if (!host.ok) return this.complete(findings);
    const release = await this.attempt(findings, RuntimeCheck.Release, () =>
      this.ports.release(input),
    );
    if (!release.ok) return this.complete(findings);
    const roles = await this.attempt(findings, RuntimeCheck.Roles, () =>
      this.ports.roles(input, release.value, host.value),
    );
    if (!roles.ok) return this.complete(findings);
    await this.attempt(findings, RuntimeCheck.State, () =>
      this.ports.state(roles.value, host.value),
    );
    await this.attempt(findings, RuntimeCheck.Images, () =>
      this.ports.images(release.value, roles.value, host.value),
    );
    await this.attempt(findings, RuntimeCheck.Inventory, () =>
      this.ports.inventory(roles.value, host.value),
    );
    return findings;
  }

  private async attempt<T>(
    findings: RuntimeFinding[],
    check: RuntimeCheck,
    work: () => Promise<T>,
  ): Promise<Attempt<T>> {
    try {
      const value = await work();
      findings.push({ check, status: RuntimeCheckStatus.Pass });
      return { ok: true, value };
    } catch {
      findings.push({ check, status: RuntimeCheckStatus.Fail });
      return { ok: false };
    }
  }

  private complete(findings: RuntimeFinding[]): readonly RuntimeFinding[] {
    return Checks.map(
      (check) =>
        findings.find((finding) => finding.check === check) ?? {
          check,
          status: RuntimeCheckStatus.Skipped,
        },
    );
  }
}
