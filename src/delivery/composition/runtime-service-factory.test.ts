import assert from "node:assert/strict";
import { basename } from "node:path";
import { test } from "node:test";
import { RuntimeRole } from "../application/supervise-runtime.js";
import { RuntimeServiceFactory } from "./runtime-service-factory.js";

test("factory selects only fixed installed roles and passes only their environment", () => {
  const calls: Array<
    Readonly<{
      entry: string;
      args: readonly string[];
      cwd: string;
      env: Readonly<Record<string, string>>;
    }>
  > = [];
  const snapshot = {
    settings: {
      repository: "fixture/project",
      repositoryId: 42,
      dockerSocket: "/socket",
      egressNetwork: "network",
      egressProxy: "http://172.30.42.2:3128",
    },
    environment: (role: RuntimeRole) => ({
      AIR_REPOSITORY: "fixture/project",
      ROLE_MARKER: role,
    }),
  };
  const service = {
    ready: Promise.resolve(),
    exited: Promise.resolve(),
    stop: async () => undefined,
  };
  const factory = new RuntimeServiceFactory(
    snapshot,
    "/trusted/checkout",
    "images.json",
    "a".repeat(40),
    { path: "/trusted/bin", home: "/trusted/home" },
    (options) => {
      calls.push(options);
      return service;
    },
  );
  for (const role of Object.values(RuntimeRole)) factory.start(role);
  assert.deepEqual(
    calls.map((call) => basename(call.entry)),
    [
      "trusted-broker-cli.js",
      "trusted-command-broker-service-cli.js",
      "console.js",
      "trusted-broker-queue-cli.js",
      "local.js",
    ],
  );
  assert.deepEqual(
    calls.map((call) => call.env),
    Object.values(RuntimeRole).map((role) => ({
      AIR_REPOSITORY: "fixture/project",
      ROLE_MARKER: role,
      AIR_MANAGED_REPOSITORY_ID: "42",
      PATH: "/trusted/bin",
      HOME: "/trusted/home",
    })),
  );
  assert.deepEqual(calls[3].args, [
    "--supervised",
    "--managed",
    "/trusted/checkout/images.json",
    "a".repeat(40),
  ]);
  assert.deepEqual(calls[0].args, ["--supervised"]);
});
