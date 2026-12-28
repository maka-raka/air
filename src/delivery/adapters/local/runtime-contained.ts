/** The contained role contract (ADR-0018): the flag that starts a role as a
 * container, where it reports readiness and where it finds its credentials.
 * The readiness marker is on the role's own tmpfs; its healthcheck tests it. */
export const ContainedFlag = "--contained";

export const ContainedPaths = {
  ready: "/tmp/air-ready",
  secrets: "/run/secrets",
} as const;
export type ContainedPaths = Readonly<{ ready: string; secrets: string }>;

/** The variables a contained queue renders its agent plan from. The
 * supervisor sets them from the verified lock; the queue has no manifest. */
export const ContainedAgentPlan = {
  project: "AIR_MANAGED_PROJECT",
  origin: "AIR_MANAGED_ORIGIN",
  image: "AIR_MANAGED_AGENT_IMAGE",
} as const;
