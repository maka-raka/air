import {
  GitHubAppCheckoutTokenIssuer,
  type CheckoutCredential,
  type GitHubAppCredentials,
} from "../adapters/github/github-app-installation-token-issuer.js";
import { required, type Env } from "./config.js";

export type TrustedCheckoutCredentialConfig = Readonly<{
  repositoryId: number;
  appId: number;
  installationId: number;
  privateKeyPem: string;
}>;

const PositiveDecimal = /^[1-9][0-9]*$/;
const ForbiddenCredentials = [
  "AIR_GITHUB_TOKEN",
  "AIR_OPERATOR_SIGNING_KEY",
  "AIR_AGENT_TOKEN",
  "AIR_AGENT_SIGNING_KEY",
  "AIR_DEPLOY_TOKEN",
  "AIR_DEPLOY_SIGNING_KEY",
  "AIR_PUSH_READ_TOKEN",
  "AIR_GITHUB_APP_PRIVATE_KEY",
  "AIR_GITHUB_APP_PRIVATE_KEY_PEM",
  "AIR_GITHUB_APP_INSTALLATION_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "GH_APP_PRIVATE_KEY",
  "AIR_AGENT_CHECKOUT_TOKEN",
  "AIR_PR_APP_PRIVATE_KEY_PEM",
] as const;

function id(env: Env, name: string): number {
  const raw = required(env, name);
  const value = Number(raw);
  if (!PositiveDecimal.test(raw) || !Number.isSafeInteger(value))
    throw new Error(`Invalid ${name}`);
  return value;
}

/** Separate trusted provisioning environment; no implicit env-file loading. */
export function readTrustedCheckoutCredentialConfig(
  env: Env,
): TrustedCheckoutCredentialConfig {
  const held = ForbiddenCredentials.filter((name) => env[name]?.trim());
  if (held.length > 0)
    throw new Error(`Checkout issuer must not hold ${held.join(", ")}`);
  return {
    repositoryId: id(env, "AIR_CHECKOUT_REPOSITORY_ID"),
    appId: id(env, "AIR_CHECKOUT_APP_ID"),
    installationId: id(env, "AIR_CHECKOUT_APP_INSTALLATION_ID"),
    privateKeyPem: required(env, "AIR_CHECKOUT_APP_PRIVATE_KEY_PEM"),
  };
}

type CheckoutTransport = Pick<GitHubAppCredentials, "request" | "now">;

/** Trusted composition only; the repository and permissions are not chosen
 * by the agent. No token files, logging, shell commands or Docker access. */
export class TrustedCheckoutCredentialRuntime {
  private readonly issuer: GitHubAppCheckoutTokenIssuer;
  private readonly repositoryId: number;

  constructor(
    config: TrustedCheckoutCredentialConfig,
    transport: CheckoutTransport = {},
  ) {
    this.repositoryId = config.repositoryId;
    this.issuer = new GitHubAppCheckoutTokenIssuer({
      repositoryId: config.repositoryId,
      appId: config.appId,
      installationId: config.installationId,
      privateKeyPem: config.privateKeyPem,
      request: transport.request,
      now: transport.now,
    });
  }

  issue(): Promise<CheckoutCredential | null> {
    return this.issuer.issueCheckout(this.repositoryId);
  }
}
