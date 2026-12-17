export const AgentCommandProtocol = {
  Method: "POST",
  Path: "/v1/command",
  MediaType: "application/json",
  MaxRequestBytes: 64 * 1024,
  MaxReplyBytes: 1024 * 1024,
} as const;

export const AgentCommandExit = { Ok: 0, Error: 1, Rejected: 2 } as const;
export type AgentCommandExit =
  (typeof AgentCommandExit)[keyof typeof AgentCommandExit];

export type AgentCommandReply = Readonly<{
  text: string;
  exitCode: AgentCommandExit;
}>;

const ExitCodes: readonly unknown[] = Object.values(AgentCommandExit);

export function commandReply(value: unknown): AgentCommandReply | null {
  if (typeof value !== "object" || value === null) return null;
  if (Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length !== 2) return null;
  if (typeof fields.text !== "string" || !ExitCodes.includes(fields.exitCode))
    return null;
  return { text: fields.text, exitCode: fields.exitCode as AgentCommandExit };
}
