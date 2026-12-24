import {
  GitHubRestClient,
  HttpMethod,
  object,
  type HttpRequest,
} from "../adapters/github/github-rest-client.js";
import { GitHubUserHttpAdapter } from "../adapters/github/user-http-adapter.js";
import {
  GitHubAppCheckoutTokenIssuer,
  GitHubAppInstallationTokenIssuer,
} from "../adapters/github/github-app-installation-token-issuer.js";
import { RuntimeRole } from "../application/supervise-runtime.js";
import type { RuntimeAdmissionPort } from "../application/run-managed-runtime.js";
import type { RuntimeRoleEnvironments } from "../adapters/local/runtime-role-environments.js";
import { required } from "./config.js";

type Snapshot = Awaited<ReturnType<RuntimeRoleEnvironments["snapshot"]>>;
type Environment = Readonly<Record<string, string>>;

const ReadRoles = [
  [RuntimeRole.Poller, "AIR_GITHUB_TOKEN"],
  [RuntimeRole.Command, "AIR_AGENT_TOKEN"],
  [RuntimeRole.Push, "AIR_PUSH_READ_TOKEN"],
  [RuntimeRole.Ui, "AIR_UI_TOKEN"],
] as const;

/** A live credential check for a disposable private pilot, never a claim that
 * PAT permissions, host isolation or repository protection were proven. */
export class RuntimePilotAdmission implements RuntimeAdmissionPort {
  constructor(
    private readonly snapshot: Snapshot,
    private readonly request: HttpRequest = (url, init) =>
      fetch(url, { ...init, redirect: "error" }),
  ) {}

  async verify(): Promise<void> {
    try {
      await this.verifyRoles();
      await this.verifyApps();
    } catch {
      throw new Error("Pilot repository or credential admission refused");
    }
  }

  private async verifyRoles(): Promise<void> {
    const clients = new Map<RuntimeRole, GitHubUserHttpAdapter>();
    const [owner, repo] = this.snapshot.settings.repository.split("/");
    for (const [role, key] of ReadRoles) {
      const token = required(this.snapshot.environment(role), key);
      const client = new GitHubRestClient({
        owner,
        repo,
        token,
        request: this.request,
      });
      const metadata = await client.call(HttpMethod.Get, "");
      this.requirePrivateRepository(metadata);
      clients.set(role, new GitHubUserHttpAdapter(client));
    }
    const poller = clients.get(RuntimeRole.Poller)!;
    const command = clients.get(RuntimeRole.Command)!;
    const ui = clients.get(RuntimeRole.Ui)!;
    const env = this.snapshot.environment(RuntimeRole.Poller);
    const operator = await poller.byLogin(required(env, "AIR_OPERATOR_LOGIN"));
    const agent = await poller.byLogin(required(env, "AIR_AGENT_LOGIN"));
    const approver = await poller.byLogin(required(env, "AIR_APPROVER_LOGINS"));
    if (new Set([operator.id, agent.id, approver.id]).size !== 3)
      throw new Error("Pilot identities must be distinct");
    if ((await poller.viewer()).id !== operator.id)
      throw new Error("Incorrect operator credential");
    if ((await command.viewer()).id !== agent.id)
      throw new Error("Incorrect agent credential");
    const viewer = await ui.viewer();
    if (viewer.id === operator.id || viewer.id === agent.id)
      throw new Error("UI must not use a service identity");
  }

  private requirePrivateRepository(data: unknown): void {
    const expected = this.snapshot.settings;
    if (!object(data) || data.id !== expected.repositoryId)
      throw new Error("Repository identity mismatch");
    if (
      typeof data.full_name !== "string" ||
      data.full_name.toLowerCase() !== expected.repository
    )
      throw new Error("Repository name mismatch");
    if (data.private !== true || data.archived !== false)
      throw new Error("Pilot requires a private, active repository");
    if (data.disabled !== false)
      throw new Error("Pilot repository is disabled or unknown");
  }

  private async verifyApps(): Promise<void> {
    const repositoryId = this.snapshot.settings.repositoryId;
    const push = this.app(
      this.snapshot.environment(RuntimeRole.Push),
      "AIR_GITHUB_APP",
    );
    const checkout = this.app(
      this.snapshot.environment(RuntimeRole.Queue),
      "AIR_CHECKOUT_APP",
    );
    const publisher = new GitHubAppInstallationTokenIssuer(push);
    const reader = new GitHubAppCheckoutTokenIssuer(checkout);
    if (!(await publisher.issue(repositoryId)))
      throw new Error("Publisher App denied");
    if (!(await reader.issueCheckout(repositoryId)))
      throw new Error("Checkout App denied");
  }

  private app(env: Environment, prefix: string) {
    return {
      repositoryId: this.snapshot.settings.repositoryId,
      appId: Number(required(env, prefix + "_ID")),
      installationId: Number(required(env, prefix + "_INSTALLATION_ID")),
      privateKeyPem: required(env, prefix + "_PRIVATE_KEY_PEM"),
      request: this.request,
    };
  }
}
