export const BrokerIdentityProtocol = {
  Method: "GET",
  Path: "/v1/identity",
  MediaType: "application/json",
  MaxBytes: 256,
} as const;

export const BrokerKind = { Push: "push", Command: "command" } as const;

export type BrokerIdentity =
  | Readonly<{ kind: typeof BrokerKind.Push; repositoryId: number }>
  | Readonly<{
      kind: typeof BrokerKind.Command;
      repositoryId: number;
      issue: number;
    }>;

/** Identity is asserted by the trusted Unix-socket listener, not the client. */
export function matchesBrokerIdentity(
  value: unknown,
  expected: BrokerIdentity,
): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  if (fields.kind !== expected.kind) return false;
  if (fields.repositoryId !== expected.repositoryId) return false;
  if (expected.kind === BrokerKind.Push)
    return Object.keys(fields).length === 2;
  if (Object.keys(fields).length !== 3) return false;
  return fields.issue === expected.issue;
}
