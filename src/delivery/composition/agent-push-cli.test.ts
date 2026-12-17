import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentPushResult } from "../adapters/local/agent-push-socket-client.js";
import {
  AgentPushCommand,
  parseAgentPushArgs,
  runAgentPush,
} from "./agent-push-cli.js";

const Old = "a".repeat(40);
const Next = "b".repeat(40);
const Args = ["12", Old, Next];

describe("agent push CLI", () => {
  it("accepts only an issue and the exact old and new SHAs", () => {
    assert.deepEqual(parseAgentPushArgs(Args, 42), {
      repositoryId: 42,
      issue: 12,
      ref: "refs/heads/air/issue-12",
      expectedHead: Old,
      newHead: Next,
    });
    for (const argv of [
      ["12", Old],
      ["12", Old, Next, "--force"],
      ["12", Old, Next, "--env-file", "agent.env"],
      ["0", Old, Next],
      ["12", Old, Old],
      ["12", Old, "HEAD"],
    ]) {
      assert.throws(() => parseAgentPushArgs(argv, 42));
    }
  });

  it("requires explicit repository and socket configuration", async () => {
    await assert.rejects(runAgentPush(Args, {}, "."), /AIR_PUSH_REPOSITORY_ID/);
    await assert.rejects(
      runAgentPush(Args, { AIR_PUSH_REPOSITORY_ID: "42" }, "."),
      /AIR_PUSH_SOCKET/,
    );
    await assert.rejects(
      runAgentPush(
        Args,
        { AIR_PUSH_REPOSITORY_ID: "42", AIR_PUSH_SOCKET: "relative.sock" },
        ".",
      ),
      /absolute/,
    );
  });

  it("does not publish if bundle preparation fails", async () => {
    const command = new AgentPushCommand(
      {
        async build() {
          throw new Error("bundle rejected");
        },
      },
      {
        async publish() {
          assert.fail("Unexpected publication");
        },
      },
    );
    await assert.rejects(command.execute(parseAgentPushArgs(Args, 42)));
  });

  it("returns an uncertain publication without retrying", async () => {
    const proposal = parseAgentPushArgs(Args, 42);
    const bundle = Buffer.from("fixture");
    const calls: unknown[] = [];
    const command = new AgentPushCommand(
      {
        async build(input) {
          assert.deepEqual(input, proposal);
          return bundle;
        },
      },
      {
        async publish(input, bytes) {
          calls.push(input);
          assert.deepEqual(bytes, bundle);
          return AgentPushResult.Uncertain;
        },
      },
    );
    assert.equal(await command.execute(proposal), AgentPushResult.Uncertain);
    assert.deepEqual(calls, [proposal]);
  });
});
