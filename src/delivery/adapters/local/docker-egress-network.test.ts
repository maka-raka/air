import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  readEgressSettings,
  validateInternalNetwork,
  validateProxyContainer,
} from "./docker-egress-network.js";

describe("isolated network preflight", () => {
  const settings = readEgressSettings("air-egress", "http://172.30.42.2:3128");
  it("requires isolated IPv4-only bridge and a matching attached proxy", () => {
    const network = {
      Name: settings.egressNetwork,
      Driver: "bridge",
      Internal: true,
      EnableIPv6: false,
      Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
      Containers: {
        id: { Name: "air-egress-proxy", IPv4Address: "172.30.42.2/24" },
      },
    };
    validateInternalNetwork(JSON.stringify([network]), settings);
    for (const change of [
      { Internal: false },
      { EnableIPv6: true },
      { Driver: "host" },
      { Name: "other" },
      { Options: {} },
      { Containers: {} },
    ])
      assert.throws(() =>
        validateInternalNetwork(
          JSON.stringify([{ ...network, ...change }]),
          settings,
        ),
      );
    assert.throws(() =>
      validateInternalNetwork(JSON.stringify([network]), {
        ...settings,
        egressProxy: "http://172.30.42.3:3128",
      }),
    );
  });
  it("rejects untrusted or noncanonical proxy settings", () => {
    for (const endpoint of [
      "http://proxy:3128",
      "http://172.30.42.2:80",
      "https://172.30.42.2:3128",
      "http://u:p@172.30.42.2:3128",
      "http://172.30.42.2:3128/path",
    ])
      assert.throws(() => readEgressSettings("air-egress", endpoint));
    assert.throws(() => readEgressSettings("--host", settings.egressProxy));
  });
});

it("rejects stopped or wrong-profile proxies", () => {
  const proxy = {
    State: { Running: true },
    Config: { Labels: { "air.egress.profile": "registry" } },
  };
  validateProxyContainer(JSON.stringify([proxy]), "registry");
  assert.throws(
    () => validateProxyContainer(JSON.stringify([proxy]), "agent"),
    /profile/,
  );
  assert.throws(
    () =>
      validateProxyContainer(
        JSON.stringify([{ ...proxy, State: { Running: false } }]),
        "registry",
      ),
    /running/,
  );
});
