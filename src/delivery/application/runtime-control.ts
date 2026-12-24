import { RuntimeRole, type RuntimeService } from "./supervise-runtime.js";

export const RuntimeAction = {
  Status: "status",
  Logs: "logs",
  Down: "down",
} as const;
export type RuntimeAction = (typeof RuntimeAction)[keyof typeof RuntimeAction];

const RoleState = {
  Idle: "not-started",
  Starting: "starting",
  Ready: "ready",
  Failed: "readiness-failed",
  Exited: "exited",
} as const;
type RoleState = (typeof RoleState)[keyof typeof RoleState];

const Phase = {
  Admission: "admission",
  Starting: "starting",
  Ready: "startup-ready",
  Stopping: "stopping",
} as const;
type Phase = (typeof Phase)[keyof typeof Phase];

const EventLimit = 64;
export const StopAcknowledged =
  "Graceful stop requested; completion is not confirmed.";
export const EmptyEvents = "No lifecycle events.";
const Roles = Object.values(RuntimeRole);

/** Only enumerated lifecycle observations, never raw child output or credentials. */
export class RuntimeControl {
  private phase: Phase = Phase.Admission;
  private stopRequested = false;
  private readonly states = new Map<RuntimeRole, RoleState>(
    Roles.map((role) => [role, RoleState.Idle]),
  );
  private readonly events: string[] = [];

  constructor(private readonly requestStop: () => void) {}

  stopping(): void {
    if (this.phase === Phase.Stopping) return;
    this.phase = Phase.Stopping;
    this.record("phase=" + this.phase);
  }

  track(role: RuntimeRole, service: RuntimeService): RuntimeService {
    if (this.phase === Phase.Admission) this.phase = Phase.Starting;
    this.update(role, RoleState.Starting);
    void service.exited.then(
      () => this.update(role, RoleState.Exited),
      () => this.update(role, RoleState.Exited),
    );
    return {
      ready: service.ready.then(
        () => this.ready(role),
        (error: unknown) => {
          this.update(role, RoleState.Failed);
          throw error;
        },
      ),
      exited: service.exited,
      stop: () => service.stop(),
    };
  }

  private ready(role: RuntimeRole): void {
    if (this.states.get(role) === RoleState.Exited) return;
    this.update(role, RoleState.Ready);
    if (this.phase === Phase.Stopping) return;
    if (Roles.every((item) => this.states.get(item) === RoleState.Ready))
      this.phase = Phase.Ready;
  }

  private update(role: RuntimeRole, state: RoleState): void {
    if (this.states.get(role) === RoleState.Exited) return;
    this.states.set(role, state);
    this.record(role + "=" + state);
    if (state === RoleState.Exited || state === RoleState.Failed)
      this.stopping();
  }

  private record(event: string): void {
    this.events.push(event);
    if (this.events.length > EventLimit) this.events.shift();
  }

  execute(action: RuntimeAction): string {
    switch (action) {
      case RuntimeAction.Status:
        return [
          "phase=" + this.phase,
          ...Roles.map((role) => role + "=" + this.states.get(role)),
        ].join("\n");
      case RuntimeAction.Logs:
        return this.events.join("\n") || EmptyEvents;
      case RuntimeAction.Down:
        this.stopping();
        this.requestStopOnce();
        return StopAcknowledged;
    }
  }

  private requestStopOnce(): void {
    if (this.stopRequested) return;
    this.stopRequested = true;
    this.requestStop();
  }

  /** Do not echo arbitrary text from even a malformed local endpoint. */
  static validReply(action: RuntimeAction, value: string): boolean {
    if (action === RuntimeAction.Down) return value === StopAcknowledged;
    const lines = value.split("\n");
    const phases = Object.values(Phase).map((phase) => "phase=" + phase);
    const roleLines = (role: RuntimeRole) =>
      Object.values(RoleState).map((state) => role + "=" + state);
    if (action === RuntimeAction.Status)
      return (
        lines.length === Roles.length + 1 &&
        phases.includes(lines[0]!) &&
        Roles.every((role, index) =>
          roleLines(role).includes(lines[index + 1]!),
        )
      );
    if (value === EmptyEvents) return true;
    const allowed = [...phases, ...Roles.flatMap(roleLines)];
    return (
      lines.length <= EventLimit &&
      lines.every((line) => allowed.includes(line))
    );
  }
}
