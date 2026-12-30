import assert from "node:assert/strict";
import { it } from "node:test";
import { GitHubRestClient } from "./github-rest-client.js";
import { GitHubDefaultBranchHistory } from "./default-branch-history.js";
import { MergeEvidence } from "../../application/default-branch-integrity.js";

const SHA = "b".repeat(40),
  PARENT = "a".repeat(40);
function fixture(
  override: Record<string, unknown> = {},
  associations: unknown[] = [{ number: 42 }],
) {
  const detail = {
    number: 42,
    merged: true,
    merge_commit_sha: SHA,
    base: { ref: "main", repo: { id: 123 } },
    merged_by: { id: 7 },
  };
  const routes: Record<string, unknown> = {
    "": { id: 123, default_branch: "main" },
    "/git/ref/heads/main": {
      ref: "refs/heads/main",
      object: { sha: SHA, type: "commit" },
    },
    [`/git/commits/${SHA}`]: { sha: SHA, parents: [{ sha: PARENT }] },
    [`/commits/${SHA}/pulls`]: associations,
    "/pulls/42": { ...detail, ...override },
  };
  const client = new GitHubRestClient({
    owner: "example",
    repo: "air",
    token: "fixture",
    request: async (url) => ({
      ok: true,
      status: 200,
      json: async () =>
        routes[new URL(url).pathname.replace("/repos/example/air", "")],
    }),
  });
  return new GitHubDefaultBranchHistory(client, 123);
}
it("checks exact ref, parent and exact merge attribution", async () => {
  const history = fixture();
  assert.equal(await history.head(), SHA);
  assert.equal(await history.firstParent(SHA), PARENT);
  assert.equal(await history.approvedMerge(SHA, [7]), MergeEvidence.Approved);
  for (const change of [
    { merged: false },
    { merge_commit_sha: PARENT },
    { merged_by: { id: 9 } },
    { base: { ref: "other", repo: { id: 123 } } },
    { base: { ref: "main", repo: { id: 456 } } },
  ])
    assert.equal(
      await fixture(change).approvedMerge(SHA, [7]),
      MergeEvidence.Unapproved,
    );
});

it("reports a merge commit without an indexed PR yet as pending", async () => {
  // Arrange
  const history = fixture({}, []);

  // Act
  const evidence = await history.approvedMerge(SHA, [7]);

  // Assert
  assert.equal(evidence, MergeEvidence.Pending);
});
