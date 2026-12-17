import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import {
  readTrustedCheckoutCredentialConfig,
  TrustedCheckoutCredentialRuntime,
} from "./trusted-checkout-credential-runtime.js";
import type { HttpRequest } from "../adapters/github/github-rest-client.js";

const NOW = 1_800_000_000_000;
const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const env = {
  AIR_CHECKOUT_REPOSITORY_ID: "42",
  AIR_CHECKOUT_APP_ID: "12",
  AIR_CHECKOUT_APP_INSTALLATION_ID: "34",
  AIR_CHECKOUT_APP_PRIVATE_KEY_PEM: privateKeyPem,
};

describe("trusted checkout credential configuration", () => {
  it("reads only explicit checkout credentials", () => {
    const config = readTrustedCheckoutCredentialConfig(env);
    assert.deepEqual(config, {
      repositoryId: 42,
      appId: 12,
      installationId: 34,
      privateKeyPem,
    });
  });

  for (const name of Object.keys(env))
    it(`requires ${name}`, () => {
      assert.throws(
        () => readTrustedCheckoutCredentialConfig({ ...env, [name]: "" }),
        new RegExp(name),
      );
    });

  for (const name of [
    "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
    "AIR_GITHUB_APP_PRIVATE_KEY",
    "AIR_GITHUB_APP_INSTALLATION_TOKEN",
    "AIR_GITHUB_TOKEN",
    "AIR_AGENT_TOKEN",
    "AIR_AGENT_SIGNING_KEY",
    "AIR_PUSH_READ_TOKEN",
    "AIR_AGENT_CHECKOUT_TOKEN",
    "AIR_OPERATOR_SIGNING_KEY",
  ])
    it(`refuses a mixed credential environment: ${name}`, () => {
      assert.throws(
        () =>
          readTrustedCheckoutCredentialConfig({ ...env, [name]: "fixture" }),
        /must not hold/,
      );
    });

  for (const raw of ["0", "-1", "4e1", "4.2", "9007199254740992"])
    it(`rejects noncanonical repository ID ${raw}`, () => {
      assert.throws(
        () =>
          readTrustedCheckoutCredentialConfig({
            ...env,
            AIR_CHECKOUT_REPOSITORY_ID: raw,
          }),
        /Invalid AIR_CHECKOUT_REPOSITORY_ID/,
      );
    });
});

describe("TrustedCheckoutCredentialRuntime", () => {
  it("issues the configured read-only token without caller-controlled scope", async () => {
    const calls: Array<Parameters<HttpRequest>> = [];
    const runtime = new TrustedCheckoutCredentialRuntime(
      readTrustedCheckoutCredentialConfig(env),
      {
        now: () => NOW,
        request: async (url, init) => {
          calls.push([url, init]);
          return {
            ok: true,
            status: 201,
            json: async () => ({
              token: "fixture-checkout-credential",
              repositories: [{ id: 42 }],
              permissions: { contents: "read" },
              expires_at: new Date(NOW + 3_600_000).toISOString(),
            }),
          };
        },
      },
    );

    const credential = await runtime.issue();

    assert.deepEqual(credential, {
      token: "fixture-checkout-credential",
      repositoryId: 42,
      expiresAt: NOW + 3_600_000,
    });
    assert.equal(calls.length, 1);
    const [url, init] = calls[0]!;
    assert.equal(
      url,
      "https://api.github.com/app/installations/34/access_tokens",
    );
    assert.deepEqual(JSON.parse(init.body ?? ""), {
      repository_ids: [42],
      permissions: { contents: "read" },
    });
  });

  it("does not fall back to the push issuer when GitHub returns write", async () => {
    const calls: Array<Parameters<HttpRequest>> = [];
    const runtime = new TrustedCheckoutCredentialRuntime(
      readTrustedCheckoutCredentialConfig(env),
      {
        now: () => NOW,
        request: async (url, init) => {
          calls.push([url, init]);
          return {
            ok: true,
            status: 201,
            json: async () => ({
              token: "fixture-write-credential",
              repositories: [{ id: 42 }],
              permissions: { contents: "write" },
              expires_at: new Date(NOW + 3_600_000).toISOString(),
            }),
          };
        },
      },
    );

    assert.equal(await runtime.issue(), null);
    assert.equal(calls.length, 1);
  });
});
