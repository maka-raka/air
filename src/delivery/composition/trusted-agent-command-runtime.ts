import {
  AgentCliCommand,
  parseAgentArgs,
  type AgentInvocation,
} from "./agent-cli.js";
import { DeliveryRecordCodec } from "../adapters/codec/delivery-record-codec.js";
import { DeliveryRecordKind } from "../application/delivery-record.js";
import type { AgentCommandReply } from "../adapters/local/agent-command-protocol.js";

const QuestionFlag = "--question";
const SummaryFlag = "--summary";
const FactsFlag = "--facts";
const CheckFlag = "--check";
const ReportFields = new Set([
  "taskSize",
  "miniDesign",
  "verdict",
  "pullRequest",
  "headSha",
  "artifact",
  "recommendation",
  "risk",
  "lenses",
  "lensVerdicts",
]);

type Execute = (invocation: AgentInvocation) => Promise<AgentCommandReply>;

/** Trusted boundary: one issue, seven delivery commands, inline data only.
 * No host paths, arbitrary argv execution, API methods or actor inputs. */
export class TrustedAgentCommandRuntime {
  private readonly codec = new DeliveryRecordCodec();

  constructor(
    private readonly issue: number,
    private readonly executeInvocation: Execute,
  ) {
    if (!Number.isSafeInteger(issue) || issue <= 0)
      throw new Error("Invalid trusted agent issue");
  }

  async execute(value: unknown): Promise<AgentCommandReply | null> {
    const invocation = this.parse(value);
    if (!invocation) return null;
    return this.executeInvocation(invocation);
  }

  private parse(value: unknown): AgentInvocation | null {
    if (!Array.isArray(value) || !value.every((arg) => typeof arg === "string"))
      return null;
    const [command, issue, ...rest] = value as string[];
    if (issue !== String(this.issue)) return null;
    if (!this.allowed(command, rest)) return null;
    try {
      const invocation = parseAgentArgs(value as string[]);
      if (!this.inlineOnly(invocation)) return null;
      if (
        invocation.command === AgentCliCommand.Report &&
        !this.validReport(invocation)
      )
        return null;
      return invocation;
    } catch {
      return null;
    }
  }

  private inlineOnly(invocation: AgentInvocation): boolean {
    if (invocation.command === AgentCliCommand.Block)
      return "text" in invocation.question;
    if (invocation.command === AgentCliCommand.Report)
      return "text" in invocation.summary;
    return true;
  }

  private allowed(command: string | undefined, rest: string[]): boolean {
    switch (command) {
      case AgentCliCommand.Context:
      case AgentCliCommand.Start:
      case AgentCliCommand.Lenses:
      case AgentCliCommand.PullRequest:
        return rest.length === 0;
      case AgentCliCommand.Gate:
        return rest.length === 0 || this.gateCheck(rest);
      case AgentCliCommand.Block:
        return rest.length === 2 && rest[0] === QuestionFlag;
      case AgentCliCommand.Report:
        return this.reportArgs(rest);
      default:
        return false;
    }
  }

  private gateCheck(rest: string[]): boolean {
    return rest.length === 1 && rest[0] === CheckFlag;
  }

  private reportArgs(rest: string[]): boolean {
    if (rest.length !== 5 || rest[1] !== SummaryFlag) return false;
    return rest[3] === FactsFlag;
  }

  private validReport(
    invocation: Extract<
      AgentInvocation,
      { command: typeof AgentCliCommand.Report }
    >,
  ): boolean {
    if (!Object.keys(invocation.facts).every((key) => ReportFields.has(key)))
      return false;
    return (
      this.codec.decode(
        JSON.stringify({
          kind: DeliveryRecordKind.Report,
          phase: invocation.phase,
          at: new Date(0).toISOString(),
          facts: invocation.facts,
        }),
      ) !== null
    );
  }
}
