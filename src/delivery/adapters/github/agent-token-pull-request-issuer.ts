import type { PullRequestTokenIssuer } from "./github-app-installation-token-issuer.js";
import type { InstallationToken } from "./github-app-privileged-writer.js";

/** How long one PR provisioning may use the token before it is refused. */
const ValidityMs = 10 * 60_000;

/**
 * The agent's own repository token as the PR writer, inside the trusted
 * command broker that already holds it. The agent process never receives it.
 * It writes nothing but the PR that `GitHubIssuePullRequestProvisioner`
 * derives and verifies: `air/issue-<n>` into the default branch.
 */
export class AgentTokenPullRequestIssuer implements PullRequestTokenIssuer {
  constructor(
    private readonly token: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!token.trim()) throw new Error("Agent token required");
  }

  async issuePullRequest(
    repositoryId: number,
  ): Promise<InstallationToken | null> {
    return {
      token: this.token,
      repositoryId,
      expiresAt: this.now() + ValidityMs,
    };
  }
}
