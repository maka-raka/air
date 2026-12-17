import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it } from "node:test";
import { GitHubAppCheckoutTokenIssuer } from "./github-app-installation-token-issuer.js";
import type { HttpRequest } from "./github-rest-client.js";

const NOW = 1_800_000_000_000;
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = keys.privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString();

function payload(overrides: Record<string, unknown> = {}) {
  return {
    token: "fixture-checkout-credential",
    expires_at: new Date(NOW + 3_600_000).toISOString(),
    repositories: [{ id: 42 }],
    permissions: { contents: "read", metadata: "read" },
    ...overrides,
  };
}

function fixture(
  responseBody: unknown = payload(),
  status = 201,
  requestOverride?: HttpRequest,
) {
  const calls: Array<{
    url: string;
    init: Parameters<HttpRequest>[1];
  }> = [];
  const request: HttpRequest = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: status === 201,
      status,
      json: async () => responseBody,
    };
  };
  const issuer = new GitHubAppCheckoutTokenIssuer({
    appId: 12,
    installationId: 34,
    repositoryId: 42,
    privateKeyPem,
    request: requestOverride ?? request,
    now: () => NOW,
  });
  return { issuer, calls };
}

describe("GitHubAppCheckoutTokenIssuer", () => {
  it("requests only contents read for one repository with a signed JWT", async () => {
    const { issuer, calls } = fixture();

    const credential = await issuer.issueCheckout(42);

    assert.deepEqual(credential, {
      token: "fixture-checkout-credential",
      repositoryId: 42,
      expiresAt: NOW + 3_600_000,
    });
    assert.ok(Object.isFrozen(credential));
    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(
      call.url,
      "https://api.github.com/app/installations/34/access_tokens",
    );
    assert.equal(call.init.method, "POST");
    assert.deepEqual(JSON.parse(call.init.body ?? ""), {
      repository_ids: [42],
      permissions: { contents: "read" },
    });
    const jwt = call.init.headers.Authorization.slice("Bearer ".length);
    const parts = jwt.split(".");
    assert.equal(parts.length, 3);
    assert.equal(
      verify(
        "RSA-SHA256",
        Buffer.from(parts.slice(0, 2).join(".")),
        keys.publicKey,
        Buffer.from(parts[2] ?? "", "base64url"),
      ),
      true,
    );
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
    assert.equal(claims.iss, 12);
    assert.ok(claims.exp > claims.iat);
  });

  it("accepts contents read without an implicit metadata field", async () => {
    const { issuer } = fixture(payload({ permissions: { contents: "read" } }));
    assert.ok(await issuer.issueCheckout(42));
  });

  it("rejects a caller-selected repository before issuing", async () => {
    const { issuer, calls } = fixture();
    assert.equal(await issuer.issueCheckout(43), null);
    assert.deepEqual(calls, []);
  });

  for (const repositories of [undefined, [], [{ id: 43 }], [{ id: "42" }]]) {
    it(`rejects repository scope ${JSON.stringify(repositories)}`, async () => {
      const { issuer } = fixture(payload({ repositories }));
      assert.equal(await issuer.issueCheckout(42), null);
    });
  }

  it("rejects a multi-repository installation token", async () => {
    const { issuer } = fixture(
      payload({ repositories: [{ id: 42 }, { id: 43 }] }),
    );
    assert.equal(await issuer.issueCheckout(42), null);
  });

  for (const permissions of [
    undefined,
    [],
    {},
    { contents: "write" },
    { contents: "read", metadata: "write" },
    { contents: "read", issues: "write" },
    { contents: "read", pull_requests: "write" },
    { contents: "read", workflows: "write" },
    { contents: "read", administration: "write" },
    { contents: "read", issues: "read" },
    { contents: "read", unknown: "read" },
  ])
    it(`rejects permissions ${JSON.stringify(permissions)}`, async () => {
      const { issuer } = fixture(payload({ permissions }));
      assert.equal(await issuer.issueCheckout(42), null);
    });

  for (const expires_at of [
    undefined,
    "not-a-date",
    new Date(NOW - 1000).toISOString(),
    new Date(NOW + 30_000).toISOString(),
    new Date(NOW + 61 * 60_000 + 1).toISOString(),
  ])
    it(`rejects invalid token expiry ${expires_at}`, async () => {
      const { issuer } = fixture(payload({ expires_at }));
      assert.equal(await issuer.issueCheckout(42), null);
    });

  for (const token of [undefined, "", " ", "token\n", "a b", 42])
    it(`rejects invalid token ${JSON.stringify(token)}`, async () => {
      const { issuer } = fixture(payload({ token }));
      assert.equal(await issuer.issueCheckout(42), null);
    });

  it("rejects an oversized opaque token", async () => {
    const { issuer } = fixture(payload({ token: "x".repeat(16_385) }));
    assert.equal(await issuer.issueCheckout(42), null);
  });

  it("rejects a non-successful issuance response", async () => {
    const { issuer } = fixture(payload(), 403);
    assert.equal(await issuer.issueCheckout(42), null);
  });

  it("rejects a malformed JSON response without forwarding its error", async () => {
    const { issuer } = fixture(payload(), 201, async () => ({
      ok: true,
      status: 201,
      json: async () => {
        throw new Error("fixture-private-response");
      },
    }));
    assert.equal(await issuer.issueCheckout(42), null);
  });

  it("fails closed on a transport error without retrying", async () => {
    const calls: string[] = [];
    const { issuer } = fixture(payload(), 201, async (url) => {
      calls.push(url);
      throw new Error("fixture-private-error");
    });
    assert.equal(await issuer.issueCheckout(42), null);
    assert.equal(calls.length, 1);
  });
});
