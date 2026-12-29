import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EgressConnectPolicy, EgressProfile } from "./egress-connect-proxy.js";

describe("egress CONNECT policy", () => {
  it("resolves only explicit host and port once, returning the exact IPv4 address", async () => {
    const seen: string[] = [];
    const policy = new EgressConnectPolicy(
      EgressProfile.Registry,
      async (host) => {
        seen.push(host);
        return ["1.1.1.1"];
      },
    );
    assert.equal(await policy.address("registry.npmjs.org:443"), "1.1.1.1");
    assert.deepEqual(seen, ["registry.npmjs.org"]);
    for (const authority of [
      "github.com:443",
      "registry.npmjs.org:80",
      "registry.npmjs.org.attacker.test:443",
      "127.0.0.1:443",
      "[::1]:443",
      "registry.npmjs.org.:443",
      "registry.npmjs.org@evil.test:443",
      "REGISTRY.NPMJS.ORG:443",
    ])
      await assert.rejects(policy.address(authority), /denied/);
    assert.equal(seen.length, 1);
  });
  it("rejects empty and mixed DNS results, including private and metadata ranges", async () => {
    for (const addresses of [
      [],
      ["1.1.1.1", "127.0.0.1"],
      ["169.254.169.254"],
      ["100.100.100.200"],
      ["10.0.0.1"],
      ["172.16.1.1"],
      ["192.168.1.1"],
      ["::ffff:8.8.8.8"],
      ["224.1.1.1"],
      ["198.18.0.1"],
    ]) {
      const policy = new EgressConnectPolicy(
        EgressProfile.Agent,
        async () => addresses,
      );
      await assert.rejects(policy.address("api.anthropic.com:443"), /denied/);
    }
  });
  it("permits only agent profile's additional hosts", async () => {
    const policy = new EgressConnectPolicy(EgressProfile.Agent, async () => [
      "8.8.8.8",
    ]);
    assert.equal(await policy.address("github.com:443"), "8.8.8.8");
    await assert.rejects(policy.address("example.com:443"), /denied/);
  });
  it("lets an agent download a release asset, never the registry profile", async () => {
    // Arrange
    const resolve = async () => ["8.8.8.8"];
    const agent = new EgressConnectPolicy(EgressProfile.Agent, resolve);
    const registry = new EgressConnectPolicy(EgressProfile.Registry, resolve);
    const host = "release-assets.githubusercontent.com:443";

    // Act
    const address = await agent.address(host);

    // Assert
    assert.equal(address, "8.8.8.8");
    await assert.rejects(registry.address(host), /denied/);
  });
});
