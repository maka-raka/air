import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentCommandArgs, parseAgentArgs } from "./agent-cli.js";
import type { AgentInvocation } from "./agent-cli.js";
import { TrustedAgentCommandRuntime } from "./trusted-agent-command-runtime.js";

function fixture() {
  const calls: AgentInvocation[] = [];
  const runtime = new TrustedAgentCommandRuntime(42, async (invocation) => {
    calls.push(invocation);
    return { text: "ok", exitCode: 0 };
  });
  return { runtime, calls };
}

describe("trusted agent command runtime", () => {
  for (const args of [
    ["context", "42"],
    ["start", "42"],
    ["gate", "42"],
    ["gate", "42", "--check"],
    ["lenses", "42"],
    ["pr", "42"],
    ["block", "42", "--question", "Need a decision"],
    ["report", "42", "build", "--summary", "Summary", "--facts", "{}"],
  ])
    it(`accepts canonical ${args[0]} command`, async () => {
      const { runtime, calls } = fixture();
      const reply = await runtime.execute(args);
      assert.deepEqual(reply, { text: "ok", exitCode: 0 });
      assert.deepEqual(calls, [parseAgentArgs(args)]);
    });

  for (const args of [
    ["start", "43"],
    ["start", "042"],
    ["start", "42", "--env-file", "/secret"],
    ["gate", "42", "--force"],
    ["pr", "42", "--base", "release"],
    ["pr", "43"],
    ["block", "42", "--question-file", "/secret"],
    ["report", "42", "build", "--summary-file", "/secret", "--facts", "{}"],
    [
      "report",
      "42",
      "build",
      "--summary",
      "text",
      "--facts",
      '{"actor":"human"}',
    ],
    [
      "report",
      "42",
      "build",
      "--summary",
      "text",
      "--facts",
      '{"verdict":"invalid"}',
    ],
    ["report", "42", "fake", "--summary", "text", "--facts", "{}"],
    ["doctor", "42"],
    ["push", "42"],
    ["gh", "42", "api", "/user"],
    { command: "start", issue: 42, token: "secret" },
    ["start", 42],
    null,
  ])
    it(`rejects ${JSON.stringify(args)} without dispatch`, async () => {
      const { runtime, calls } = fixture();
      assert.equal(await runtime.execute(args), null);
      assert.deepEqual(calls, []);
    });

  it("preserves report and question as data even when they resemble flags", async () => {
    const { runtime, calls } = fixture();
    const args = ["block", "42", "--question", "--question-file /secret"];
    assert.ok(await runtime.execute(args));
    assert.deepEqual(calls, [parseAgentArgs(args)]);
  });

  it("uses canonical inline arguments for the client request", async () => {
    const invocation = parseAgentArgs([
      "report",
      "42",
      "build",
      "--facts",
      '{"pullRequest":5}',
      "--summary",
      "Summary",
    ]);
    assert.deepEqual(await agentCommandArgs(invocation), [
      "report",
      "42",
      "build",
      "--summary",
      "Summary",
      "--facts",
      '{"pullRequest":5}',
    ]);
  });
});
