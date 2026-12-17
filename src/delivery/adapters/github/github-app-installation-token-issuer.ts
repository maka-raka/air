import { createPrivateKey, sign } from "node:crypto";
import type { HttpRequest } from "./github-rest-client.js";
import { object } from "./github-rest-client.js";
import type {
  GitHubAppTokenIssuer,
  InstallationToken,
} from "./github-app-privileged-writer.js";

export type GitHubAppCredentials = Readonly<{
  appId: number;
  installationId: number;
  privateKeyPem: string;
  repositoryId: number;
  request?: HttpRequest;
  now?: () => number;
  apiUrl?: string;
}>;

const Permission = { Write: "write", Read: "read" } as const;
type AppPermission = (typeof Permission)[keyof typeof Permission];
type PermissionProfile = Readonly<Record<string, AppPermission>>;
const PermissionName = { Metadata: "metadata" } as const;
const Profiles = {
  Push: { contents: Permission.Write },
  Checkout: { contents: Permission.Read },
  PullRequest: {
    contents: Permission.Read,
    issues: Permission.Read,
    pull_requests: Permission.Write,
  },
} as const;
const Http = { Post: "POST" } as const;
const MIN_VALIDITY_MS = 30_000;
const CHECKOUT_MAX_VALIDITY_MS = 61 * 60_000;
const UnsafeCheckoutToken = /[^\x21-\x7e]/;
const MAX_CHECKOUT_TOKEN_LENGTH = 16_384;

function base64url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

/** Internal trusted transport; callers select a fixed profile, not user input. */
class ScopedInstallationTokenIssuer {
  private readonly request: HttpRequest;
  private readonly now: () => number;
  private readonly apiUrl: string;

  constructor(
    private readonly credentials: GitHubAppCredentials,
    private readonly permissions: PermissionProfile,
    private readonly maxValidityMs?: number,
  ) {
    const { appId, installationId, repositoryId, privateKeyPem } = credentials;
    if (!Number.isSafeInteger(appId) || appId <= 0) {
      throw new Error("Invalid GitHub App ID");
    }
    if (!Number.isSafeInteger(installationId) || installationId <= 0) {
      throw new Error("Invalid installation ID");
    }
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
      throw new Error("Invalid repository ID");
    }
    if (!privateKeyPem.trim())
      throw new Error("Missing GitHub App private key");
    this.request =
      credentials.request ??
      ((url, init) => fetch(url, { ...init, redirect: "error" }));
    this.now = credentials.now ?? Date.now;
    this.apiUrl = (credentials.apiUrl ?? "https://api.github.com").replace(
      /\/$/,
      "",
    );
  }

  async issue(repositoryId: number): Promise<InstallationToken | null> {
    if (repositoryId !== this.credentials.repositoryId) return null;
    const nowSeconds = Math.floor(this.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64url(
      JSON.stringify({
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        iss: this.credentials.appId,
      }),
    );
    const unsigned = `${header}.${claims}`;
    const signature = sign(
      "RSA-SHA256",
      Buffer.from(unsigned),
      createPrivateKey(this.credentials.privateKeyPem),
    ).toString("base64url");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await this.request(
        `${this.apiUrl}/app/installations/${this.credentials.installationId}/access_tokens`,
        {
          method: Http.Post,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${unsigned}.${signature}`,
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            repository_ids: [repositoryId],
            permissions: this.permissions,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) return null;
      return this.validate(repositoryId, await response.json());
    } finally {
      clearTimeout(timeout);
    }
  }

  private validate(
    repositoryId: number,
    payload: unknown,
  ): InstallationToken | null {
    if (!object(payload)) return null;
    if (typeof payload.token !== "string" || !payload.token.trim()) {
      return null;
    }
    if (typeof payload.expires_at !== "string") return null;
    const expiresAt = Date.parse(payload.expires_at);
    if (!Number.isFinite(expiresAt)) return null;
    const remaining = expiresAt - this.now();
    if (remaining <= MIN_VALIDITY_MS || !Number.isFinite(remaining))
      return null;
    if (this.maxValidityMs !== undefined && remaining > this.maxValidityMs)
      return null;
    if (!Array.isArray(payload.repositories)) return null;
    if (payload.repositories.length !== 1) return null;
    const repository: unknown = payload.repositories[0];
    if (!object(repository) || repository.id !== repositoryId) return null;
    if (!object(payload.permissions)) return null;
    if (!this.isScopedPermission(payload.permissions)) return null;
    return { token: payload.token, repositoryId, expiresAt };
  }

  private isScopedPermission(permissions: Record<string, unknown>): boolean {
    const required = Object.entries(this.permissions).every(
      ([name, value]) => permissions[name] === value,
    );
    if (!required) return false;
    return Object.entries(permissions).every(([name, value]) => {
      if (name === PermissionName.Metadata) return value === Permission.Read;
      if (!Object.hasOwn(this.permissions, name)) return false;
      return this.permissions[name] === value;
    });
  }
}

/** Publisher-only profile. Never return this credential to the agent. */
export class GitHubAppInstallationTokenIssuer implements GitHubAppTokenIssuer {
  private readonly issuer: ScopedInstallationTokenIssuer;

  constructor(credentials: GitHubAppCredentials) {
    this.issuer = new ScopedInstallationTokenIssuer(
      credentials,
      Profiles.Push,
    );
  }

  issue(repositoryId: number): Promise<InstallationToken | null> {
    return this.issuer.issue(repositoryId);
  }
}

export type CheckoutCredential = InstallationToken;

/** Trusted issuer with a distinct, immutable read-only profile and method.
 * The App private key stays outside the agent; only a verified checkout
 * credential may cross the boundary. The extra minute tolerates clock skew. */
export class GitHubAppCheckoutTokenIssuer {
  private readonly issuer: ScopedInstallationTokenIssuer;

  constructor(credentials: GitHubAppCredentials) {
    this.issuer = new ScopedInstallationTokenIssuer(
      credentials,
      Profiles.Checkout,
      CHECKOUT_MAX_VALIDITY_MS,
    );
  }

  async issueCheckout(
    repositoryId: number,
  ): Promise<CheckoutCredential | null> {
    try {
      const credential = await this.issuer.issue(repositoryId);
      if (!credential) return null;
      if (
        UnsafeCheckoutToken.test(credential.token) ||
        credential.token.length > MAX_CHECKOUT_TOKEN_LENGTH
      )
        return null;
      return Object.freeze(credential);
    } catch {
      // Never forward a token, key or upstream exception to the caller.
      return null;
    }
  }
}

export interface PullRequestTokenIssuer {
  issuePullRequest(repositoryId: number): Promise<InstallationToken | null>;
}

/** Dedicated trusted PR profile: no Contents: write or Issues: write. */
export class GitHubAppPullRequestTokenIssuer implements PullRequestTokenIssuer {
  private readonly issuer: ScopedInstallationTokenIssuer;

  constructor(credentials: GitHubAppCredentials) {
    this.issuer = new ScopedInstallationTokenIssuer(
      credentials,
      Profiles.PullRequest,
      CHECKOUT_MAX_VALIDITY_MS,
    );
  }

  async issuePullRequest(
    repositoryId: number,
  ): Promise<InstallationToken | null> {
    try {
      const credential = await this.issuer.issue(repositoryId);
      if (!credential) return null;
      if (
        UnsafeCheckoutToken.test(credential.token) ||
        credential.token.length > MAX_CHECKOUT_TOKEN_LENGTH
      )
        return null;
      return Object.freeze(credential);
    } catch {
      return null;
    }
  }
}
