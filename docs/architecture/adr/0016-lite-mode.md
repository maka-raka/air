# ADR-0016 — Lite Mode for Repositories Without Branch Rules

- **Status:** Proposed for review (implemented: `air doctor`, `air-check`)
- **Date:** 2026-11-20
- **Scope:** A second operating mode, `AIR_MODE=lite`, for repositories whose plan offers no branch rules, and what AIR does instead of relying on them
- **Builds on:** [ADR-0007](0007-threat-model-and-trust-boundaries.md) (threat model), [ADR-0010](0010-zero-trust.md) (zero trust), [ADR-0014](0014-demo-mode.md) (demo mode)
- **Tracking:** [#92](https://github.com/maka-raka/air/issues/92), [#91](https://github.com/maka-raka/air/issues/91)

## Context

The [repository hardening](../../engineering/security-hardening.md) protects the default branch with rulesets. On GitHub, a private repository on the Free plan can't have rulesets or classic branch protection, and its Actions minutes are limited. On such a repository `air doctor --strict` never passes, and the review gate never opens without a green check. AIR should still be usable there for $0, without pretending the branch is protected.

Demo mode (ADR-0014) is not the answer. It is meant for a throwaway repository, relaxes the separation of roles, and `air doctor` always fails in it. Lite mode is for real work and keeps every trust rule that doesn't depend on branch rules.

|                                                                  | `standard` (default)    | `lite`                                                                                        |
| ---------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------- |
| Default-branch rules                                             | required                | not checked; `air doctor` warns that the branch is unprotected                                |
| Checks behind the review gate                                    | CI                      | `air-check` runs the project's check locally; the operator sets the `air/check` commit status |
| Agent's access to code                                           | write                   | read only; `air push` (operator) pushes `air/issue-<issue>` branches only _(planned)_             |
| Changes that bypass AIR                                          | blocked by the platform | detected: the operator moves them off the default branch and opens an issue _(planned)_       |
| Releases and deploys                                             | from the default branch | only commits with a signed gate record _(planned)_                                            |
| Separate agent, operator and approver; signed records; audit log | kept                    | kept                                                                                          |

## Decision

### `AIR_MODE`

`AIR_MODE` is `standard` (default when unset) or `lite`. Any other value is an error. It is read from the environment or `.env.air`, like every other AIR setting.

### `air doctor`

- A new finding status, `warn`, is reported but never blocks, even with `--strict`.
- The platform adapter reports the default-branch rules (including who may bypass them) apart from the rest of its checklist.
- In `standard`, they are required as before. If any is missing or unreadable, `air doctor` adds a `warn` that points to `AIR_MODE=lite`.
- In `lite`, they are not checked. `air doctor` adds one `warn` (`mode.lite`) that says the platform doesn't protect the default branch.

### `air-check <issue>`

A separate command that uses the operator's token (`AIR_GITHUB_TOKEN`, checked against `AIR_OPERATOR_LOGIN`), like `air-deploy` uses the deployer's. It:

1. takes the pull request from the delivery's latest trusted Build report, the same one the review gate reads;
2. refuses a missing or closed pull request, or one whose head is in another repository;
3. sets `air/check` to `pending`, fetches the head commit, and runs `AIR_CHECK_COMMAND` in a network-disabled Docker sandbox on a detached `git worktree` in a temporary directory, never in the project's own checkout;
4. strips `AIR_*`, `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` from the environment of the command **and of every git call**, and forcibly removes the Docker container on timeout (`AIR_CHECK_TIMEOUT_MS`, 30 minutes by default);
5. runs git with `core.hooksPath=/dev/null` and `core.fsmonitor=false`. Git takes hooks from the project's checkout (a husky-style `core.hooksPath` too), and `git worktree add` runs `post-checkout`. The agent can write to that checkout, so without this a hook it planted would run with the operator's token in its environment;
6. writes the output to `.air/checks/<sha>.log`, sets `air/check` to `success` or `failure` (or `error` if the check couldn't run), and records the outcome in `.air/audit-check.jsonl`.

### Review gate in `lite`

Ignoring the agent's statuses (#94) is not enough in `lite`. There, Claude Code may run with the owner's own `gh` credentials, and a status set with them is not the agent's. So in `lite` the review gate **requires** `air/check`, and counts it only from the operator (by immutable ID): an `air/check` from anyone else is ignored, and without the operator's `success` on the head commit the gate stays closed. Both the poller and `air gate` read `AIR_MODE` for this. Any other status or check run on the commit must pass too, so in `lite` disable workflows that can't run: a run that fails to start (for example on a billing block) keeps the gate closed. The operator's token needs **Commit statuses: read and write**.

The agent must never run `air-check`. The command uses a token the agent doesn't hold, but on one machine it can reach the same `.env.air`, so the installed skill forbids it. Step 2 adds a Claude Code deny rule.

### Trusted push evidence (foundation, not active in agent runtime)

The broker accepts the existing Docker branch convention only:
`refs/heads/air/issue-<issue>`. The request's numerical repository ID is
not authority; it must match the broker's configured immutable repository
ID, the independently obtained approval, the repository returned by GitHub,
and the privileged writer's repository scope. Approval binds the issue, exact
ref, previous head and approved new commit. The read adapter checks repository
identity before and after reading the remote ref and comparison; the writer
still must enforce the same identity at publication.

Missing or mismatched evidence denies the request. The approval port remains
trusted-only; this does not implement the authenticated approval store, import
a local bundle into the publishing path, or remove the agent's legacy write
credential. Do not enable privileged publication or close #124 on this basis.

### Quarantine publication proof (not enabled in agent runtime)

A trusted-only publication port receives the same immutable proposal after
independent evidence and quarantine validation. The local Git publisher is
configured with the target repository ID and an operator-owned absolute
bare repository path. It repeats the ancestry check and pushes the exact
approved SHA to the canonical issue branch using an explicit old-SHA lease.
A stale lease, missing branch, non-fast-forward or no-op is rejected. No
network credentials or GitHub access are enabled by this local adapter.

The source quarantine and target must be isolated from the agent, with trusted
configuration. A transport error may leave an ambiguous outcome; do not retry
blindly, verify the ref independently. The live GitHub transport, authenticated
approval store, history-wide protected-path review and credential isolation
are still required before enabling publication in the runtime or closing #124.

### GitHub App publication adapter (not activated)

The GitHub-specific adapter shares the native lease transport with the local
publication proof. It uses the broker's installation token issuer, requires
a token scoped to the one configured repository and Contents:write (implicit
Metadata:read is permitted), verifies the repository's immutable ID and name
via authenticated REST, and checks expiry again before pushing.

The Git URL is constructed from trusted configuration, not from the proposal.
The HTTPS Git invocation uses an environment-backed, URL-scoped Basic auth
header rather than a credential in argv, remote URL, or persisted Git config.
HTTPS only, TLS verification and no redirects; global config and credential
helpers are disabled. The native exact old-SHA lease remains the mutation
precondition. Only a successful fast-forward result counts as a publish.
A timeout or uncertain result must be reconciled independently.

The token is visible to the privileged process and its Git child; environment
scoping is not an OS isolation boundary. Quarantine and its Git configuration
must be broker-owned and inaccessible to the agent. No consumer/runtime
wiring or real GitHub write test is included here. Continue tracking this
through #111; authenticated approvals, per-request staging, protected-path
history checks and agent credential removal remain required.

### Signed push approvals

The operator can issue an Ed25519-signed approval in the distinct push-approval
signature domain. The signed tuple binds repository ID, issue, canonical issue
ref, expected remote HEAD and approved commit, together with issuance and
expiration timestamps (maximum lifetime 15 minutes). The reader needs only the
public key. Missing, malformed, mismatched, future-dated, expired or invalidly
signed approvals fail closed.

The filesystem adapter requires an existing absolute, process-owned 0700
directory and private 0600 regular files. The operator controls the directory
and its parent path; the agent must not have access to them or the signing key.
Approval replacement is atomic; symlinks and oversized records are rejected.
This is an approval store, not a one-time consumption or revocation ledger.
The same exact tuple may be approved until expiry; the native remote lease
still guards against stale HEADs.

The quarantine evidence provider verifies repository identity and the existing
remote ref without requiring the proposed local commit to exist on GitHub.
The broker refreshes evidence after local validation and before dispatching
publication. Expiry is checked at that boundary, not guaranteed throughout
an external Git operation. This change does not activate the runtime or
at that stage provide an authenticated operator issuance CLI. Per-request isolation,
history-wide protected-path checks and credential removal remain tracked in
#111.

### Operator-only approval issuance

The separate trusted command `push-approval-cli` writes the existing signed
approval format only after an explicit human review of the exact new commit.
It is not part of the agent CLI or runtime and is not exposed as a package bin.
Run it from a trusted AIR installation, never from the agent's checkout.
The operator process must have an independently configured private environment:
`AIR_REPOSITORY`, `AIR_PUSH_REPOSITORY_ID`, `AIR_PUSH_OPERATOR_ID`,
`AIR_PUSH_AGENT_ID` (immutable numeric IDs), the operator's
`AIR_GITHUB_TOKEN`, the push approver's `AIR_PUSH_APPROVER_SIGNING_KEY` and
`AIR_PUSH_APPROVER_PUBLIC_KEY` (a separate pair since ADR-0019; the broker
refuses approvals signed with the operator key), and `AIR_PUSH_APPROVAL_DIR`
(existing private absolute directory).
It does not load a repository-controlled environment file.

After examining the exact proposed commit in a trusted reviewing environment,
the operator runs the installed AIR build's command with the issue number and
both full commit SHAs:

```sh
node dist/src/delivery/composition/push-approval-cli.js 12 <old-sha> <reviewed-sha> --confirm-reviewed
```

Replace the placeholder SHAs with real 40-character lowercase hexadecimal
commit IDs. The command verifies the configured repository ID, authenticated
operator ID, current repository write/admin permission, open non-PR issue,
canonical issue branch and exact remote HEAD. The operator and agent IDs must
be distinct. Unavailable or mismatched evidence prevents writing; the
signature expires after five minutes. The approval is not a push, and does
not itself prove review, ancestry or protected-path safety. Only use this
command after actual review of the commit; the quarantine broker separately
verifies the complete history and atomically guards the remote ref. No
consumer runtime or agent permissions are changed by this issuance slice.

### History-wide protected path validation

The trusted quarantine reader collects the final tree diff and the union of
paths changed by every commit reachable from the proposed SHA but not the
expected SHA. Every parent edge is inspected, including merge parents and
side branches. Renames are treated as deletion plus addition; submodule
changes cannot be suppressed by Git diff configuration. The existing path
policy is applied to this union, including workflows, .gitmodules and all
three supported CODEOWNERS locations.

A change subsequently reverted still counts. Merge edges are deliberately
conservative: a protected path differing from any parent is denied even if
the final tree matches the expected head. Empty intermediate commits are
allowed, but an empty final diff is still denied. Incomplete or unrelated
history, invalid paths, Git failures, or exceeding 128 new commits, 256
parent edges, 299 distinct paths, a 128 KiB command output or the 15-second
total scan budget fail closed. The reader requires a trusted, complete
quarantine; this is not runtime isolation or an authenticated issuance
workflow.

### Per-request quarantine lifecycle

The local trusted broker no longer receives a quarantine repository path.
After independently resolving and authorizing the proposal, its injected
session factory allocates a fresh directory under an operator-owned absolute
0700 root. It copies at most 32 MiB from a regular, single-link ingress file
using a no-follow descriptor into a private 0600 bundle snapshot, then initializes
an empty bare Git repository with no templates. It fetches only the exact
approved expected SHA from a configured, operator-controlled complete bare
seed repository mapped to the configured repository ID. No working tree,
agent configuration, alternates or credentials are shared. The operator
must maintain the seed repository from the trusted remote and resolve the
ingress path; neither the staging root nor the seed or their parents may be
agent-writable. The agent must not be able to read the private staging root.

Validation and publication use that same snapshot, repository and immutable
proposal. Evidence is refreshed before publication. Each evaluation or
publication disposes its own staging directory after success, denial or
exception; failed setup also attempts cleanup. Cleanup failure is reported
separately because publication may already have occurred; reconcile the
remote ref before retrying. Process termination or filesystem failure may
leave private residue; operators must monitor and remove orphan sessions
safely. Deployment-level concurrency, disk quotas and orphan recovery remain
separate concerns.

This changes the local quarantine broker only. It does not activate the
legacy socket/runtime composition, provide the trusted mirror refresh or
authenticated operator issuance workflow at that stage, or remove agent write credentials.

### Fresh trusted seed from GitHub

Instead of a shared mutable mirror, a trusted adapter can allocate a private,
disposable bare seed for each independently authorized request under the same
operator-owned staging root. It binds the configured immutable repository ID
to the fixed GitHub owner/repository and canonical issue ref. It verifies
repository identity and the expected HEAD through REST before and after
fetching only that ref over HTTPS, then checks the fetched ref's exact SHA.
The existing quarantine factory copies the expected commit into its own fresh
object database and verifies the seed is bare and complete. The seed is
removed before the quarantine is returned; a failed fetch or cleanup denies
the request and attempts to remove both temporary resources.

The Git child has a minimal environment, disabled hooks, templates,
credential helpers, redirects and other protocols, verified TLS, object
checking, and a repository-scoped authorization header passed via the child
environment only for the fetch. The trusted deployment must provision an
actual read-only repository-scoped token, a trusted executable path, and a
private root whose ancestors and processes are inaccessible to the agent.
The adapter does not infer token permissions from its spelling.

This is a refresh and quarantine adapter, not runtime activation; the broker
must still independently authorize every request and recheck the exact lease
immediately before publication. The fresh-seed approach fetches the selected
branch's history on every request; deployment must configure disk quotas,
concurrency limits and orphan cleanup. Real Git tests simulate the remote
locally, including concurrent refreshes and intervening branch updates;
a live GitHub consumer run remains required.

### Trusted quarantine broker composition

The trusted composition root now assembles the signed approval store with
the operator public key only, the quarantine-specific remote evidence
provider, the fresh trusted seed factory, history-wide validation and the
repository-scoped GitHub App publisher. All components share one configured
repository identity. The App credential issuer is constructed from trusted
configuration; neither the approval signer nor an agent-provided evidence
provider is accepted. The read credential must be separately provisioned
with actual read-only access.

The runtime offers trusted-only evaluate and publish methods. The input
contains the exact proposal identifiers and a bundle path resolved by a
trusted caller; changed paths are independently derived from Git objects.
Evaluation never requests a write credential. Publication rechecks remote
evidence and short-lived approval before the publisher obtains an
installation token and executes the old-SHA lease.

This replaces the previous composition of the legacy metadata-only socket
broker; the old transport is not reused or activated. No listener, CLI
registration or implicit environment-file loading is introduced. Ingress,
OS separation, directory ownership and ancestry, resource limits, App
credential provisioning and agent write credential removal remain deployment
and integration work under #124. A trusted path must never originate from
an untrusted request. The installed consumer live GitHub test is still
required. Integration tests use real local Git repositories and signed
approval files, with mock GitHub HTTP and HTTPS-to-local transport only.

### Bounded trusted bundle ingress

The new Unix-domain socket receiver composes a trusted runtime publication
port and a filesystem ingress adapter. It does not reuse the legacy
metadata-only broker. There is no TCP listener, installed entrypoint,
agent-side CLI, or Docker activation in this slice.

Protocol: POST to /v1/push with Content-Type application/octet-stream,
a positive Content-Length of at most 32 MiB, and one X-Air-Proposal header
containing a JSON object (at most 2048 bytes). The only accepted metadata
fields are repositoryId, issue, ref, expectedHead and newHead. Repository
identity and canonical issue branch are checked before staging. The binary
body is the Git bundle; no sender-selected filesystem path, credentials,
approval flags or changed paths are accepted. Transfer encoding and
duplicate protocol headers are rejected. Do not transmit GitHub credentials.

The socket directory and the separate ingress directory must be absolute,
broker-owned 0700 directories; their ancestors must be trusted. The socket
is 0600. The receiver accepts at most eight connections, one request per
connection and one active staging/publication per receiver. Headers and
request upload time are bounded. Every accepted upload is streamed into a
private 0600 file in a newly created private directory; exact byte count
is checked before dispatch. Files are removed after success or denial
and on errors. The broker independently snapshots and validates the received
bundle and verifies signed approval and remote head before using the
repository-scoped GitHub App publisher.

A 204 response means the broker reported successful publication and cleanup;
403 means denial, 429 means busy, 503 means unavailable or possibly ambiguous
publication. Responses contain no body or privileged details. Disconnect,
timeout, cleanup or publication failure can leave an ambiguous remote outcome;
never automatically retry a push. Independently reconcile the exact ref.
Stop closes connections and waits for accepted operations to finish.

Do not expose the socket to arbitrary host processes or mount its parent,
ingress, quarantine or approval directories into an agent container. Socket
access alone is not authorization and does not establish OS isolation.
A separately reviewed deployment must expose only the intended socket to the
isolated agent, enforce quotas and manage orphan cleanup; the agent-side
client, launcher changes, credential removal and installed consumer E2E
still remain under #124. The socket-to-runtime test uses real local Git,
signed approvals, mocked GitHub REST and local substitution for HTTPS Git.

### Agent push command

The agent can submit an explicitly reviewed commit through the installed
AIR CLI from a checkout containing the local canonical issue branch:

```sh
air push 12 <expected-head> <reviewed-new-head>
```

Both SHAs must be full lowercase SHA-1 commit IDs; the existing remote
issue branch must already have the expected HEAD. Configuration comes
only from explicit AIR_PUSH_REPOSITORY_ID and AIR_PUSH_SOCKET (absolute
Unix socket path). Unlike other agent commands, push does not load .env.air,
accept flags, or compose credential-bearing agent services. It does not
create the initial issue branch, request or issue an approval, or infer
authority from local state.

The unprivileged builder verifies that the canonical local issue ref matches
the reviewed commit and that the old commit is an ancestor. It uses native
Git to create an incremental version-2 bundle to bounded binary stdout,
with a 32 MiB output cap and subprocess timeout, no Git credentials in the
child environment, and no temporary refs or direct remote mutation. The
bundle header must advertise exactly the requested ref and exact reviewed
SHA. The builder's checks are convenience and data minimization, not an
authorization boundary; the receiver independently validates every object.

The client sends exactly one binary POST over the configured Unix socket
using the shared bounded protocol; no agent token, filesystem path or
caller evidence goes on the wire. A complete 204 is success. A 202 means the
broker validated the commit and holds it for an exact-commit approval
(ADR-0019); the command exits 3 and must not be repeated. Explicit
rejection/busy yields exit 2. Missing socket, transport error, timeout or
unknown server result yields exit 1 with an uncertain-outcome message,
even if the failure might have preceded publication. Never retry blindly
or fall back to direct Git push; independently reconcile the exact remote
ref. No server error body or Git subprocess output is printed.

This CLI is not yet wired into Docker or the launcher and does not remove
the legacy agent write credential or prevent a compromised existing agent
from pushing directly. Broker isolation, socket provisioning, read-only
agent credentials, trusted reporting, first-branch provisioning and live
consumer acceptance remain under #124. The socket-to-runtime test uses the
actual client and incremental bundle builder with real local Git, signed
approvals and mocked GitHub HTTP/HTTPS transport.

### Planned steps (separate changes)

1. Run `air-check` from the operator's poller when a delivery's pull request has a new head, so nobody has to start it.
2. Agent without write access to code, `air push` for issue branches only, and `air init --mode lite` with Claude Code deny rules for plain `git push`, `--force`, `--no-verify` and the operator's key.
3. A watchdog on the default branch, and releases and deploys only from commits with a signed gate record.
4. GitHub Apps instead of service accounts, with private keys kept outside the repository (#91).

## Consequences

- In `lite`, nothing on the platform stops a direct push to the default branch. AIR detects and reports it after the fact, and won't release it.
- In `lite`, the agent and the operator run on the same machine as the same OS user. Deny rules and key storage stop mistakes. As the hardening guide says, they aren't a security boundary, and a deliberate bypass on that machine is possible. Only `standard` gives a platform-enforced guarantee.
- The checked code is the agent's code, and it runs as that same user. Stripping the environment keeps tokens in memory out of reach, not files: the code can read `.env.air`, the owner's `gh` login (`~/.config/gh/hosts.yml`, an admin token for the repository) and SSH keys. With those it could push, change repository settings or close the watchdog's alert. A process that leaves the process group (`setsid`, a double fork) also outlives the timeout. Running the agent and `air-check` in containers without the owner's credentials (the Docker runtime) is the planned way to close this; until then, treat a `lite` check as no stronger than the agent itself.
- On a repository owned by a personal account, a bot collaborator can't use a fine-grained token, only a classic one, and a classic token for a private repository has full `repo` access, code included. "Read-only agent" (step 2) needs GitHub App tokens (#91) or an organization-owned repository.
- Switching from `lite` to `standard` means applying the branch rules and setting `AIR_MODE=standard`. No accounts or keys change.

## Dependency preparation for sandboxed checks (design under review)

The current sandbox intentionally mounts the source tree read-only and runs without network access. A Node.js project requiring `node_modules` cannot be checked successfully with this image alone. Never solve this by running `npm install` on the operator host or by exposing its home directory, npm credentials, SSH keys, or Docker socket to untrusted code.

The proposed implementation is a two-stage, fail-closed pipeline:

1. **Prepare** an ephemeral Docker build context from the exact detached commit SHA. Use an AIR-owned Dockerfile, never a Dockerfile from the PR. Copy only the package manifest and committed lockfile. Require `package-lock.json` and run `npm ci --ignore-scripts --no-audit --no-fund` with no credentials, no host mounts, and no access to the operator's Docker socket. Use an explicitly pinned base image.
2. **Check** using a separate ephemeral container with `--network none`, `--read-only`, no privileges, and only the prepared dependencies. Keep the source tree read-only; if build output is required, copy sources into a bounded container-local scratch directory. Never expose dependency preparation's network to the checked command.
3. **Clean up** the build image, scratch volumes, and check container on success, failure, timeout, and process interruption. Reject missing Docker, missing lockfiles, failed installs, and cleanup failures.
4. **Verify** that the dependency tree belongs to the exact lockfile of the checked commit. Do not reuse a cache across untrusted commits unless it is keyed by the lockfile digest and independently verified.
5. **Test** against a real dependency-bearing TypeScript fixture and negative cases: lifecycle scripts, malicious `.npmrc`, outbound network requests, secret-file probes, process detachment, and failed Docker operations.

This design is **not yet implemented**. The `sandbox-integration` job tests the existing container boundary, not dependency installation. The Docker daemon itself is privileged: run this pipeline on an isolated worker, not a workstation containing operator credentials. Do not declare issue #110 complete until these conditions have executable tests.
