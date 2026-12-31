# ADR-0019 — Push Approval and PR Provisioning in the Contained Runtime

- **Status:** Proposed for review
- **Date:** 2026-12-30
- **Scope:** How a build in the contained runtime (`air up --pilot`, ADR-0018) gets from the agent's local commit to a published `air/issue-<n>` branch and an AIR-opened pull request. This covers how the operator reviews the exact commit, who signs the approval, how the approval reaches the push broker, and which process opens the PR.
- **Builds on:** [ADR-0007](0007-threat-model-and-trust-boundaries.md) (threat model), [ADR-0010](0010-zero-trust.md) (zero trust), [ADR-0016](0016-lite-mode.md) (signed push approvals, quarantine broker, bundle ingress), [ADR-0018](0018-containerized-trusted-runtime.md) (contained runtime)
- **Tracking:** [#251](https://github.com/maka-raka/air/issues/251), [#261](https://github.com/maka-raka/air/issues/261), [#259](https://github.com/maka-raka/air/issues/259) (deferred), [#195](https://github.com/maka-raka/air/issues/195) (live pilot)

## Context

The first live run of the contained runtime on Docker Desktop (#195) got through requirements. It stopped at build. The agent committed `d81640b` locally and correctly refused to go further, because three pieces of the broker-only flow have no path in the contained topology:

1. **Approval delivery.** `push-approval-cli` writes a signed approval into `AIR_PUSH_APPROVAL_DIR`. In the contained runtime that directory is the `push-approvals` volume, and only the push broker mounts it. The host can't reach it, for the same reason the command control socket moved into the queue (ADR-0018 step 5).
2. **Exact-commit review.** The agent's commit exists only in its stopped container. A resumed build runs in a new container, and the recreated commit has a different SHA, so an approval of the first commit can never match. The pilot extracted the commit with `docker cp`. That is neither supported nor verified.
3. **PR provisioning.** `trusted-pull-request-provision-cli` needs a separate PR App (Pull requests: write). That App is not part of the five role files, admission or the managed lifecycle.

The pilot also showed two things the original question list did not cover.

- **The operator signing key already runs in a long-running role.** The poller role file requires `AIR_OPERATOR_SIGNING_KEY` and the operator's `AIR_GITHUB_TOKEN`, and the push broker verifies push approvals with `AIR_OPERATOR_PUBLIC_KEY`. So a compromised poller can sign a push approval today. Moving approval issuance to the host does not help while the broker accepts that key.
- **Check results.** Fine-grained tokens can't read `/commits/{sha}/check-runs` in a private repository. This was settled separately in [#267](https://github.com/maka-raka/air/pull/267) (#255): in lite mode the gate reads only commit statuses and requires the operator-signed `air/check`. Admission accepts only private targets, so no Checks App is needed. This ADR doesn't change that.

## Decision

### 1. The broker holds the exact commit until it is approved

`air push <n> <expected> <new>` stays the agent's only publish path, with the same bundle protocol. What changes is how the broker treats a valid bundle that has no approval yet:

- The broker runs the whole existing validation first:
  - repository identity and canonical ref;
  - the bundle header and objects;
  - ancestry;
  - history-wide protected paths;
  - the remote expected head;
  - the integrity checkpoint.

  A failure is still `403`.
- If the bundle passes and no valid approval exists, the broker **holds** it and answers `202 Accepted`. `air push` exits with a distinct status that means "held for approval". It prints the issue and both SHAs, and nothing else.
- The agent then blocks the build (T03) with a report that names both SHAs. It does not wait, retry or resume to push again.
- If a valid approval for the exact tuple already exists, the broker publishes immediately and answers `204`, as today.

The held bundle is the agent's original bytes, so review and publication see the commit the agent made, and no resume is needed before publication.

Rules for held proposals, all enforced by the broker:

- They are stored under `held/<issue>/` in the `push-quarantine` volume. The agent never sees that volume.
- **There is at most one per issue.** A newer valid submission replaces the older one, and the replacement is audited. An approval of the replaced tuple can no longer match.
- At most 8 are held in total. The existing 32 MiB bundle limit applies. A held proposal expires after 24 hours. When the store is full, a new submission is `429`, never an eviction.
- **Publication repeats every check.** After an approval, the broker does not trust anything about the held proposal: it refreshes evidence, takes a fresh seed, runs history-wide validation, checks the integrity checkpoint and the approval's expiry, and publishes under the exact old-SHA lease. A remote head that moved makes the proposal stale. A stale proposal is discarded and audited, never rebased.
- The broker scans held proposals at startup and every few seconds. It publishes the ones that have a valid approval. Held proposals live on the volume, so they survive `air down` and a restart.

### 2. Push approvals get their own key, held only on the host

- **A new key pair signs push approvals.** The private half, `AIR_PUSH_APPROVER_SIGNING_KEY`, is held only by the operator's host control plane, in a private file next to the role files. It is never in a role file and never staged as a Compose secret. The role-file check refuses that variable name in every role.
- **The push role names the matching public key.** It is `AIR_PUSH_APPROVER_PUBLIC_KEY`. The broker verifies push approvals with that key **only**. Approvals signed with the operator key are refused.
- **Admission keeps the two keys separate.** It refuses an approver public key that equals `AIR_OPERATOR_PUBLIC_KEY`. It verifies the private file's mode and owner and that the file matches the push role's public key.
- **`air onboard --prepare` generates the pair.** It writes the private file `0600` and adds the public key to the push role scaffold.
- **The signature domain and tuple stay as ADR-0016 defines them.** The tuple is repository ID, issue, canonical ref, expected head and approved commit. Lifetime is at most 15 minutes, and issuance uses 5.
- **The legacy entrypoint moves to the new key too.** The non-contained `push-approval-cli` switches to `AIR_PUSH_APPROVER_SIGNING_KEY`. There is one approval key per repository in either mode.

### 3. Host commands for review and approval, with one-shot trusted containers

Two operator commands join the host control plane. Each runs the work that needs a project volume in a one-shot service of the project's Compose plan. That service is a trusted container, not a role:

| Service         | Image                      | Network | Secrets | Mounts                                                    | Runs as      |
| --------------- | -------------------------- | ------- | ------- | --------------------------------------------------------- | ------------ |
| `push-review`   | pinned AIR runtime image   | none    | none    | `push-quarantine`, subpath `held`, read-only              | runtime user |
| `push-approval` | pinned AIR runtime image   | none    | none    | `push-approvals`, read-write                              | runtime user |

Both services have a read-only root and drop all capabilities. Compose runs them with `run --rm --no-deps`, and they exit when done. The supervisor's control socket and the long-running roles are not involved.

Both commands take the managed form, `<manifest-file> <approved-commit-sha> <role-env-directory>`, before their own arguments, like `air up`. Each renders its one-shot service into a private plan of its own that names the project's volumes as external, so a project that never started fails instead of creating a volume.

*Implementation note:* the agent's bundle is incremental, so it can't be diffed without the base objects. The broker therefore renders the review (commits, stat and patch, cut at 2 MiB) from the validated quarantine when it holds the commit, and keeps it beside the bundle. `push-review` only reads and escapes it. Protected paths never reach a held proposal: such a commit is refused before it is held.

**`air push-review <issue>`**

It prints the held proposal:

- the tuple and its age;
- the commit list (author, committer and message);
- `--stat`;
- the changed paths with the protected-path verdict;
- the full patch.

Output is bounded to 2 MiB with an explicit truncation notice. Control characters and escape sequences are escaped. The output is agent-authored content and is labelled untrusted.

`--export <new-bundle-file>` writes the bundle to a new, operator-chosen absolute path on the host for review in a separate clone with `git fetch`. The command never fetches it into the project's own checkout.

**`air push-approve <issue> <expected-head> <new-head> --confirm-reviewed`**

1. **Check the request against GitHub on the host.** The checks are the ones `push-approval-cli` runs today: authenticated operator ID, repository write permission, an open non-PR issue, the canonical branch and the exact remote head. They use the operator token from the poller role file, which the host already reads for admission.
2. **Refuse a stale tuple.** The tuple must equal the currently held proposal, which the host reads through `push-review`. A replaced or expired proposal is refused.
3. **Sign on the host.** The record is signed with the approver key. The key never leaves the host process.
4. **Import the record.** The signed record goes over stdin to `push-approval`. That service only checks the signature with the public key and the record's shape and size, then writes it with the existing `SignedPushApprovalStore`. It holds no credential, and a forged record fails the broker's own verification anyway.
5. **Let the broker publish.** The broker's next scan picks up the approval and publishes the held proposal. The command waits for the outcome reported through the next item and prints `published`, `stale`, `refused` or `uncertain`. `uncertain` means reconcile the remote ref, never retry blindly.

The broker reports each held proposal's outcome (`held`, `published`, `stale`, `expired`, `replaced`) as a small record in the `held/<issue>/` directory, and `push-review` reads that record. No new socket is opened between the host and a role.

### 4. The push broker opens the PR, with no new role

Opening the PR needs no new role. The approver decided this in review of this ADR, as #261 proposes.

- **The push role gets an optional, separate PR App.** Its credentials are `AIR_PR_APP_ID`, `AIR_PR_APP_INSTALLATION_ID` and `AIR_PR_APP_PRIVATE_KEY_PEM`, mounted as Compose secrets in the push role only. The push App keeps only Contents: write. Admission verifies the PR App's exact permission profile on the target repository: Pull requests write, Contents read, Issues read, and nothing else. Admission also refuses a PR App that is the same App as the push App.
- **The PR App is used only after a publication.** The broker's credential guard stops refusing the PR App key. The broker requests a PR App token only after a successful publication, never on the ingress or validation path. It uses no agent-supplied input beyond the already verified issue number and the published head.
- **The broker pins the published head.** It calls `GitHubIssuePullRequestProvisioner.provision` with the published head as `expectedHead` and the current default-branch head as `expectedBase`, read once and pinned. The PR has the fixed title and `AIR-Issue: #<n>`. It is never updated or merged.
- **Existing or unclear PRs.** A matching open PR is a no-op. An ambiguous outcome is `reconcile-required` for the operator, and the request is kept rather than retried.
- **Failures don't touch the push.** A failure to open the PR never reverts or fails the push. It is reported in `air status` and the console.
- **The PR App is optional.** Without its credentials in the push role, nothing changes: the operator opens the PR with `trusted-pull-request-provision-cli`, as today.

The agent gets no PR permission. An AIR-opened PR is not a review or merge approval.

### 5. The build resumes on the published head

After the commit is published and the PR is open, the approver unblocks the build (T04). The resumed agent:

- gets the published `air/issue-<n>` from the checkout App, at the approved SHA;
- learns the PR from its context;
- has the operator run `air-check` on that head;
- passes the build gate with `{"pullRequest": <n>, "headSha": <approved sha>}`.

Further changes repeat the held-proposal cycle.

### 6. Policy-based approval (#259) is deferred

`manual` is the only approval mode this ADR introduces. A later `policy` mode must:

- come back for architectural review;
- never count as code review or merge approval;
- leave the approver key on the host only. The broker may evaluate the policy in process, and then it needs no signing key at all.

## Architecture

- **Domain:** unchanged. Held proposals are trusted-runtime state, not delivery state. The build still blocks and unblocks through T03 and T04.
- **Application:** unchanged. Push publication is trusted-only composition under the adapters (ADR-0016), not an application use case.
- **Adapters (local):**
  - `HeldPushProposalStore`: bounded per-issue store on the quarantine volume, with outcome records.
  - `TrustedPushBroker` gains `hold` and a scan that calls the existing `publish` path.
  - The bundle ingress maps "no approval" to held (`202`) instead of denied.
  - `SignedPushApprovalStore` verifies with the approver public key.
- **Adapters (GitHub):** `GitHubIssuePullRequestProvisioner` and `GitHubAppPullRequestTokenIssuer` are reused unchanged. The push broker composition calls them after a successful publication.
- **Composition:**
  - New one-shot entrypoints `push-review-cli` and `push-approval-import-cli`.
  - The host commands `air push-review` and `air push-approve` go in the host CLI.
  - `RuntimeComposePlan` gains the two one-shot services. The roles stay the five of ADR-0018.
  - `RuntimeRoleSchema` gains `AIR_PUSH_APPROVER_PUBLIC_KEY` and the optional PR App variables in `push`.
- **Dependencies:** no new packages. The architecture model needs no new layer or dependency rule. If an implementation slice needs one, it comes back here for review.

## Trust boundaries

- **Agent to push broker.** No change in what the agent can send. The only new outcome it can observe is `held`. The agent never reads held proposals, approvals or outcome records.
- **Host to volumes.** The host writes into a volume only through `push-approval`. That service has no credential and no network. Everything it writes is either verified (by the service and again by the broker) or refused. The host reads a volume only through `push-review`, which mounts the held subpath read-only.
- **Approver key.** It is only on the host, in a file and in the short-lived `air push-approve` process. No role and no container holds it. A compromised poller can no longer sign a push approval. A compromised push broker can publish only what it already could: it holds the push App, and the approval was never what stood between it and GitHub.
- **Two write capabilities in the push broker.** The push broker is the only trusted process that parses agent-supplied bytes, and it now holds two write Apps: Contents and Pull requests. This is accepted to avoid a sixth role. The PR App can only open a PR, never change code or merge. Its token is requested only after a publication, and the PR it opens still needs human review and merge.
- **Review content.** Everything `push-review` prints is agent-authored. It is escaped, bounded and labelled. `--export` writes outside the project's checkout and never runs git in it.

## Consequences

- Build no longer depends on an agent retry window or on extracting containers. The operator can review and approve hours later, within the 24-hour hold.
- Each published change costs one operator review and one approval command. That is the price of `manual` mode until #259 is decided.
- One more key pair per repository, generated by onboarding, and optional PR App credentials in the push role. The runtime keeps five roles.
- Existing push approvals signed with the operator key stop working when the broker switches keys. The switch happens with the release that introduces the approver key, and the release notes name it.
- The poller still holds the operator signing key for its own records. That is now outside the push path, and the threat model should keep tracking it.

## Verification and rollout

Each slice keeps `npm run quality:check` green and its CI smoke tests in step.

1. **Approver key.**
   - Schema, scaffold and onboarding.
   - Admission: separate keys, private file, and the role-file refusal of the private variable.
   - The broker verifies only with the approver key.
   - Tests: an operator-signed approval is refused; equal keys fail admission.
2. **Held proposals.**
   - `hold`, the replacement, limit and expiry rules, the scan and re-validation at publication, the `202` mapping, and the agent's held exit status.
   - Tests with real local Git and mocked GitHub cover: held → approved → published; replaced; expired; stale remote head; and a protected path, which is still `403` and never held.
3. **One-shot services and host commands.**
   - `push-review` and `push-approval` in the Compose plan, and `air push-review` and `air push-approve`.
   - A credential-free smoke test in both native Docker CI jobs and on Docker Desktop. It holds a fixture bundle, reviews it, approves it with a fixture key and sees the broker record the approval. This meets #251's requirement that CI cover the approval channel without credentials.
4. **PR provisioning in the push broker.**
   - The optional PR App variables in the push role, the permission-profile admission, and the call after publication with idempotent and ambiguous outcomes.
   - Tests: no PR App token is requested on a held, denied or failed push; a failed PR never fails the push.
5. **Agent skill and context.** Update the build step in `templates/claude/skills/air-delivery/SKILL.md`:
   - a held push blocks the build with both SHAs;
   - a resumed build uses the published head and the AIR-opened PR;
   - `npx air pr` stays only for non-contained runtimes.
6. **Live acceptance** on the disposable private target (#195):
   - build reaches a published `air/issue-<n>` approved by exact SHA;
   - the branch has exactly one AIR-opened PR with `AIR-Issue: #<n>`;
   - review and merge stay human.

   Record the results in #195 and #251.

## Alternatives considered

- **Resume the agent and approve the recreated commit.** Every resume produces a new SHA, so the operator approves something they did not review, or chases the agent. Rejected.
- **Extract the commit with `docker cp` from the stopped container.** It works, but it reads agent-controlled container state from the host and is not repeatable across engines. Rejected as a supported path.
- **Keep signing with the operator key.** That key is already in the long-running poller, so issuing approvals on the host would add no protection. Rejected.
- **A host-to-broker control socket for approvals.** On Docker Desktop the host can't reach a volume socket, so a socket would need a TCP listener or a relay, which ADR-0018 rejected. Rejected.
- **Sign approvals inside a one-shot container that receives the key as a secret.** The key would then exist briefly in the VM and in a Compose secret file. Signing on the host is simpler and keeps the key where it already is. Rejected.
- **A sixth `pr` role with only the PR App.** It would keep one write capability per process, but it adds a role, a volume and a request queue to the managed lifecycle. Rejected by the approver: opening the PR needs no new role.
- **The PR App in the poller.** The poller already holds the operator token and signing key. Rejected.
- **A Checks App so the gate can read check runs.** #267 settled this for lite mode, and admission accepts only lite private targets. Not needed now.
