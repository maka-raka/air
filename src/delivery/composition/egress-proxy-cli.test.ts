import assert from "node:assert/strict";
import { it } from "node:test";
import { readProxyArgs } from "./egress-proxy-cli.js";

it("requires known profile and explicit non-wildcard IPv4 bind", () => {
  assert.deepEqual(readProxyArgs(["registry", "172.30.42.2"]), {
    profile: "registry",
    bind: "172.30.42.2",
  });
  for (const args of [
    [],
    ["other", "172.30.42.2"],
    ["agent", "0.0.0.0"],
    ["agent", "::"],
    ["agent", "proxy"],
  ])
    assert.throws(() => readProxyArgs(args));
});
