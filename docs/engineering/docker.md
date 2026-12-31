# Running AIR in Docker

AIR's poller and each agent run can live in their own container ([ADR-0011](../architecture/adr/0011-agent-execution.md)). This keeps the operator's and the agent's secrets in separate processes and gives every agent run a fresh checkout of one repository, with no access to your machine's logins.

Do [Adopting AIR](install.md) steps 1–3 and [Repository Hardening](security-hardening.md) first. The target project must have AIR in its `package-lock.json`: the agent container runs the AIR version the project pins.

## Architecture compatibility and distribution

The Docker images CI workflow builds the poller and agent on native Linux
AMD64 and ARM64 runners, rather than assuming an emulated build proves runtime
compatibility. The existing AMD64 checks stay in place. ARM64 additionally
checks image architecture, non-root execution, tool startup, egress profiles
and isolated broker sockets with synthetic credentials. Both jobs must pass
before the existing release gate can consider that commit tested.

### Publish digest-pinned images (operator only)

The manual **Docker distribution** workflow is intended for an already
published, reviewed AIR release at the exact current main SHA. First
configure the `docker-release` environment with appropriate independent
approval and deployment branch protections, and verify the release-tag
ruleset (#113). Do not dispatch the workflow until the maintainer authorizes
publication and both architecture jobs and all release prerequisites pass.
Never move an existing release tag to make this workflow accept it; use a
new approved version/tag. The workflow verifies the tag object, release
artifact and exact commit's CI; it builds and probes each architecture
without registry write credentials, then an approval-gated job publishes
the indexes without running the image code. The final attach job has release
write permission but no package write permission.

The workflow pushes unique, version-associated run tags for both images
(no `latest`), verifies both platform digests in each registry index, attests
the index digests and attaches an attested `air-images.json` to the release
without overwriting an existing manifest. Incomplete publication does not
authorize consumption; do not use an index unless the release manifest and
attestations verify. Retain only reviewed release artifacts and handle
failed-run tags according to the operator's retention policy. Registry
visibility and permissions are separate owner decisions; the workflow
does not change them.

For a released version with an attached manifest, download and verify it
before pulling (replace TAG with the approved release):

```sh
# COMMIT is the independently approved full release commit SHA.
gh release download "$TAG" --repo maka-raka/air --pattern air-images.json
signer=maka-raka/air/.github/workflows/docker-distribution.yml
gh attestation verify air-images.json --repo maka-raka/air \
  --signer-workflow "$signer" --source-ref refs/heads/main \
  --source-digest "$COMMIT" --deny-self-hosted-runners
jq -e --arg tag "$TAG" --arg commit "$COMMIT" '
  .schemaVersion == 1 and .release == $tag and .commit == $commit and
  .platforms == ["linux/amd64","linux/arm64"] and
  (.images.runtime | test("^ghcr[.]io/maka-raka/air@sha256:[0-9a-f]{64}$")) and
  (.images.agent | test("^ghcr[.]io/maka-raka/air-agent@sha256:[0-9a-f]{64}$"))
' air-images.json >/dev/null
runtime=$(jq -er '.images.runtime' air-images.json)
agent=$(jq -er '.images.agent' air-images.json)
# Authenticate to GHCR with read-only access when required.
for image in "$runtime" "$agent"; do
  gh attestation verify "oci://$image" --repo maka-raka/air \
    --signer-workflow "$signer" --source-ref refs/heads/main \
    --source-digest "$COMMIT" --deny-self-hosted-runners
done
docker pull "$runtime"
docker pull "$agent"
```

From the target project with the matching pinned AIR package installed, the
read-only CLI check replaces the manual attestation and manifest checks:

```sh
# Use a reviewed host CLI, with gh authenticated and GHCR read access if needed.
# TAG and COMMIT must be chosen independently by the operator.
gh release download "$TAG" --repo maka-raka/air --pattern air-images.json
npx --no air docker verify air-images.json "$COMMIT"
```

The command verifies the private snapshot of the manifest, matches the installed
package version and the independently approved source commit, then verifies both
digest-pinned image attestations. It does not pull or start containers, use AIR
credential files, or save a trusted runtime configuration. Run it on the trusted
operator host (not in the agent), using an up-to-date GitHub CLI and read-only
release/registry access. A nonzero exit means the release must not be used.
Successful provenance does not replace host isolation or security acceptance.

### Guided private pilot onboarding

From the root of the disposable target repository, using an independently
reviewed installed CLI, verified-release inputs and clean trusted PATH:

```sh
air onboard --prepare air-images.json "$COMMIT" /absolute/private/air-roles
```

This first checks the fresh external target directory, verifies the release
and saves or matches the project runtime lock, then creates private role
templates bound to the repository hint in that exact verified lock. It
does not start services, prompt for tokens, issue credentials, authenticate
as a role, pull images or modify existing role directories. If the release
step or scaffold fails, inspect the retained state; the lock might already
exist and an incomplete scaffold is never automatically removed.

Fill the scoped role credentials and reviewed settings manually. Prepare
the approved local image digests and isolated Docker egress network as
described below. Repeat with the **same independently approved SHA**:

```sh
air onboard --check air-images.json "$COMMIT" /absolute/private/air-roles
```

Check mode delegates to the read-only startup preflight: it verifies the
release, lock, role files, local images/agent egress and empty scoped
inventory; it does not create or repair configuration. Only after the
separate host acceptance and live admission steps are satisfied use
`air up --pilot ... --host-accepted`. The wizard never accepts the host
acceptance flag or starts the runtime. Standalone setup and preflight commands
remain available. Use a fresh root for --prepare; use --check after manual
configuration rather than attempting to overwrite an existing root.

### Prepare private role templates

For a disposable private target, from its root with a reviewed installed AIR
CLI and a clean trusted PATH, choose a new absolute role directory outside
the checkout (its existing parent must be canonical, owned by the operator,
and not writable by others):

```sh
air setup --roles /absolute/private/air-roles
```

This creates the five schema-derived role files (0600) in a new private
directory (0700). The role files hold no host paths: the contained roles keep
their sockets, state, audit and integrity checkpoint on the project's named
Docker volumes ([ADR-0018](../architecture/adr/0018-containerized-trusted-runtime.md)).
The local credential-free origin is only a repository hint. Lite mode,
required state anchors and localhost UI binding are prefilled. Repository
IDs, logins, signing material, tokens, approved baseline, launch phases,
Docker socket, egress settings and other required values must be filled
manually using the independently reviewed scoped pilot configuration.
Choose one queue model credential. Never source the files together or commit
them; they are deliberately outside the target checkout.

Existing directories (even empty ones), symlinks, overlapping checkout
paths and unsafe parents are refused. No existing files are replaced or
read and no credentials are generated, copied or printed. If creation is
interrupted, the incomplete root is retained; inspect it manually and
choose a new root rather than overwriting. This step creates no runtime lock, pulls no image,
and does not run Docker or authorize a pilot.

### Prepare a project-local runtime lock

From the root of the target Git checkout with a credential-free GitHub origin,
keep `.air/` out of version control and run:

```sh
npx --no air setup air-images.json "$COMMIT"
```

Setup repeats release verification before writing `.air/runtime.json`. The
versioned, non-secret lock records the installed release's source SHA and image
digests, the target origin slug (a local hint, not a verified repository ID),
and a deterministic Compose project name derived from the canonical checkout
path and origin. Separate checkouts receive separate names. No credential
files, Docker services, or user Compose files are created or changed.

Repeated setup verifies provenance again and accepts only an identical existing
lock. Different content, an origin change during setup, an unsafe state
directory, or a symlinked lock is rejected; the existing lock is not replaced.
There is no force/upgrade switch yet. Review changes and retain the old lock
until an explicit upgrade/rollback flow exists. Only use this on a trusted
operator checkout; local file permissions do not defend against a malicious
process running as the same host user.

### Preview the managed broker-agent Compose plan

After successful setup, inspect the generated standalone plan:

```sh
npx --no air docker plan air-images.json "$COMMIT"
```

The command repeats release verification, checks the existing lock byte for
byte against the expected release and checkout, and prints JSON (Compose
accepts JSON as a YAML subset). It never creates a missing lock, edits
configuration, pulls images or runs containers. The preview contains the
project name and digest-pinned agent image, no build stanza, an explicit
broker-only profile, the existing isolated egress network reference and
read-only individual broker socket mounts. The image pull policy is
`never`: a future trusted startup must pull the independently verified
digest before using it. Docker CI compares the resolved service against
the existing broker-only Compose topology using synthetic inputs.

Do not execute the preview directly or combine it with legacy Compose.
It does not provision the egress network, trusted brokers or short-lived
checkout credential, and has not verified live repository identity or
host acceptance. The trusted launcher and future lifecycle command must
perform those checks and consume a freshly generated plan rather than
trust a caller-edited file.

The lock is a **candidate configuration, not admission evidence**. Future
startup must reverify release provenance, repository identity and configuration,
host isolation, and health before starting any runtime. #203 tracks managed
Compose, start/stop/status and upgrades; #195 tracks actual Docker Desktop host
acceptance. The legacy Compose path is not a fallback for broker-only lite.

### Preflight for one-command startup (lite)

Before orchestration, use the read-only phase of `air up`:

```sh
air up --check air-images.json "$COMMIT" /absolute/private/air-roles
```

`air` here is the reviewed installed CLI, not `npx`. npx puts the checkout's
`node_modules/.bin` first on PATH, and the trusted-host check refuses any PATH
entry inside the target checkout. For the version pinned in the checkout's
lockfile, run its entry point under a clean environment:

```sh
env -i HOME="$HOME" USER="$USER" TERM="$TERM" PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin \
  node node_modules/@air/delivery-core/dist/src/delivery/composition/agent-cli.js \
  up --check air-images.json "$COMMIT" /absolute/private/air-roles
```

Put the directories of Node 24, Docker and the GitHub CLI on that PATH, in an
order where the first `node` found is Node 24. Every managed command below
(`onboard`, `doctor --runtime`, `up`, `status`, `logs`, `down`) takes the same
form.

Use a canonical operator-owned directory **outside** the target checkout,
mode 0700, with five separate regular files, each mode 0600:
`poller.env`, `push.env`, `command.env`, `queue.env`, and `ui.env`.
Beside them, `push-approver.env` (also 0600) holds only
`AIR_PUSH_APPROVER_SIGNING_KEY`. It never reaches a role or a container:
it stays on the host to sign push approvals (ADR-0019). Its public key is
`AIR_PUSH_APPROVER_PUBLIC_KEY` in `push.env`. `air onboard --prepare`
generates the pair; for an existing directory, run
`air keygen push-approver` and place the two lines yourself. The check
refuses a missing or mismatched approver file, the private key in any role
file, and an approver public key equal to the operator or agent key.
Do not source these files together. The check parses them without changing
the process environment or transferring their secrets to Docker. Unknown
variables, including generic credentials and process injection variables,
are refused. Configure every file with the same `AIR_REPOSITORY` and
`AIR_MODE=lite`. Use the existing operator acceptance instructions to obtain
appropriately scoped credentials and reviewed integrity evidence.

Required role groups (in addition to repository and mode):

| Role | Required configuration |
| --- | --- |
| poller | `AIR_GITHUB_TOKEN`, `AIR_OPERATOR_SIGNING_KEY`, operator/agent logins and public keys, approvers, `AIR_STATE_ANCHORS=require`, trusted baseline, `AIR_AGENT_LAUNCH_PHASES` |
| push | push read token, publisher App ID/installation/private key, `AIR_PUSH_REPOSITORY_ID`, operator public key, `AIR_PUSH_APPROVER_PUBLIC_KEY`, trusted baseline |
| command | agent token/signing key, operator/agent logins and public keys, approvers, `AIR_STATE_ANCHORS=require`, trusted baseline, `AIR_AGENT_COMMAND_REPOSITORY_ID` |
| queue | independent checkout App ID/installation/private key and repository ID, agent login, the host's Docker client socket, agent egress network/proxy, model credential |
| ui | read-only UI token, operator/agent logins and public keys, `AIR_UI_HOST=127.0.0.1` |

Socket, state, launch, audit and checkpoint paths are not configured: the
project plan maps them to volumes. A role file that still sets one of them is
refused; remove those lines.

Variable names and optional settings are defined precisely by
`RuntimeRoleEnvironments` in the local adapter. The check rejects role
credential reuse, incompatible repository IDs, mismatched common settings,
host paths or a non-local UI binding. It also verifies the release, local
runtime lock, both local image digests, the configured agent egress topology
on the selected daemon and, with a throwaway container from the runtime image,
that the engine socket is reachable as the queue will use it. It refuses
staged secrets left in `~/.air-managed-runtime` by a run that did not stop
cleanly. Pull approved image digests
explicitly first; the check does not build, pull, start or stop services.

A successful result is **not live admission**: service-specific parsing,
remote repository and credential verification, registry-profile/sandbox and
host acceptance, signed integrity verification, service readiness and
quiescent shutdown still belong to the actual runtime. The bare
`air up` command is deliberately refused; the pilot requires explicit admission.

### Diagnose managed runtime readiness

From a trusted reviewed installed CLI, the separate managed doctor mode reports
stable pass/fail/skipped results with remediation:

```sh
air doctor --runtime air-images.json "$COMMIT" /absolute/private/air-roles
```

It checks the same operator home and PATH constraints as pilot startup, verifies
release provenance and the project lock, reads the five role files separately,
checks that no staged secrets remain from an earlier run (`staged-secrets`),
then inspects the local pinned images, egress configuration, engine socket
(`images-egress-and-engine`) and scoped container inventory. Invalid prerequisites skip
dependent checks; independent state, image and inventory probes report their
own results. Any failure or skipped check exits nonzero. Output is fixed
diagnostic text, not raw errors, credentials or environment dumps.

This mode does not load the legacy combined environment files, write runtime
configuration, acquire ownership, start, pull, remove or stop containers, or
issue live role tokens. The attestation check uses the normal trusted release
verification and may contact the registry. Passing the doctor does not establish
live repository identity, role permissions, signed integrity, ownership,
Docker Desktop host acceptance, or ongoing service health. Start still performs
its own full admission. Existing `air doctor --strict` remains unchanged.

### Managed private pilot (foreground)

The application supervisor defines the startup order: push broker, command
broker, read-only UI, poller, then queue. Each must report role-specific
readiness before the next starts; process liveness alone is not readiness.
A startup failure or unexpected exit interrupts further startup, without
automatic restart or fallback to the legacy launcher. On shutdown, both
intake roles receive graceful stop requests (poller first, then queue).
Both exits must be confirmed before checking agent/finisher quiescence.
If intake termination or inventory is unconfirmed, the supervisor refuses
to stop the remaining brokers. It never kills agent containers or removes
state. Partial startup before the queue is created needs no queue drain.

The five roles run as one Compose project per repository, from the verified,
digest-pinned runtime image
([ADR-0018](../architecture/adr/0018-containerized-trusted-runtime.md)). The
host keeps only the `air` CLI: release verification, admission, the ownership
lock, the supervisor and the private control socket. After admission the
supervisor:

- finds the engine socket's group with a throwaway container, for the queue;
- stages each role's credentials as Compose secret files in a fresh
  `air-secrets-*` directory under the private `~/.air-managed-runtime` root;
- renders the project plan beside them. Every role is read-only, drops all
  capabilities and gets only its own volumes and secrets. Only the queue gets
  the Docker socket, and the console is published on `127.0.0.1` only.

A one-shot `volume-init` service gives each fresh volume to the runtime user.
Each role then starts with `--no-deps --pull never`; readiness is the role's
healthcheck, which passes after the socket or listener binds or a queue or
poll round succeeds. A stop is SIGTERM followed by a confirmed exit 0, never a
kill. The staged secrets are removed once the queue is ready, when the start
is refused, or when the pilot stops. Agents mount only the push socket and
their own issue's command socket, as read-only volume subpaths.

Do not remove `~/.air-managed-runtime`. Docker Desktop keeps a stale view of
a directory that was removed and recreated under the same name, and then
refuses to mount the secret files beneath it until Docker Desktop restarts.

The managed runtime use case now holds one private ownership directory per
immutable repository ID under the operator's canonical home, before admission
and until a confirmed shutdown. It refuses an existing lock, including stale
locks; only manual reconciliation can clear a crash lock. This coordinates
managed callers using the same OS account and canonical home, not other users,
hosts, or manual/legacy launchers. Do not run those concurrently.

The strict inventory adapter queries all container states on the explicit
local daemon and exact broker repository ID. It refuses malformed, duplicate,
foreign or unknown results. Startup refuses any retained scoped container;
shutdown waits up to ten minutes for all containers to be exited or absent.
Paused, created, restarting, removing, dead and running states are not proof
of drain. No containers are killed, restarted, pruned or removed. A clean
child exit requested by the supervisor is required; an unexpected exit does
not establish that in-flight work completed. On uncertain shutdown retain the
ownership lock and any surviving brokers for operator reconciliation.

`air up --check` now also checks empty scoped inventory without taking the
ownership lock or changing Docker state. After actual host acceptance (#195), use a reviewed installed CLI with a clean,
trusted absolute PATH (not a project-injected npx PATH), the canonical OS home,
and a disposable private test repository only:

```sh
air up --pilot air-images.json "$COMMIT" /absolute/private/air-roles --host-accepted
```

The flag is an operator attestation, not proof of host acceptance. Do not use
production credentials. The runtime re-verifies the configuration under the
ownership lock, checks repository identity and privacy with each role's token,
checks distinct operator/agent/approver identities, and verifies the scoped
publisher and checkout App token profiles. PAT scope restrictions must still
be checked independently. The project's volumes outlive the pilot; removing
them is a separate, explicit operator step. The poller must report readiness
before queue dispatch; the broker independently enforces integrity before
provisioning.

The foreground command starts the contained roles and isolated Docker agents.
Ctrl+C requests graceful shutdown. On its clean stop the contained queue seals
command provisioning before the supervisor trusts the drain inventory;
unresolved launch evidence prevents broker shutdown and ownership release.
Inspect ambiguous state manually; never force-delete the lock. Detached start
is not implemented.

Each issue needs its branch before an approver posts `/air initialize`: a
broker-only agent refuses to create `air/issue-<n>` itself. Provision it from
the reviewed default-branch head with the push role's configuration only, as
described in [Trusted initial issue branch provisioning](#trusted-initial-issue-branch-provisioning).
At build the agent runs `air push`. The push broker validates the commit
fully and, without an approval, holds it in the quarantine volume
(`held/<issue>/`, one per issue, at most 8, for 24 hours) and answers
`202`; `air push` exits 3 and the agent blocks the build naming both SHAs
(ADR-0019 §1). Every few seconds the broker publishes a held commit whose
exact tuple has a valid approval, after repeating every check, and records
the outcome beside it.

Review and approve a held commit from the operator host, with the same
first three arguments as `air up`:

```sh
air push-review <manifest-file> <approved-commit-sha> <role-env-directory> <issue>
air push-review <manifest-file> <approved-commit-sha> <role-env-directory> <issue> --export /absolute/new/held.bundle
air push-approve <manifest-file> <approved-commit-sha> <role-env-directory> <issue> <expected-head> <reviewed-new-head> --confirm-reviewed
```

`push-review` prints the tuple and the broker's rendering of the commits,
stat and patch. All of it is agent-authored: control characters are shown
escaped. `--export` writes the bundle to a new file; fetch it only into a
separate clone, never the project's checkout. `push-approve` refuses a tuple
other than the one held, checks the operator, issue and remote head on
GitHub with the poller's operator token, signs with `push-approver.env` on
this host and hands the signed record to a one-shot container with no
network or secret. It then waits for the broker's outcome. Both run one-shot
containers from the verified runtime image (ADR-0019 §3). The managed pilot
does not open the pull request yet (#251).

Startup refuses any retained container of this repository, including the
stopped agents of earlier issues. Inspect and keep what you need as
evidence, then remove those containers before the next start.

To reconcile a retained ownership lock, first confirm all of these:

- no `air up --pilot` process for the repository is running;
- `~/.air-managed-runtime/<repository-id>` holds no `ctl` socket;
- no `air-secrets-*` directory is left in `~/.air-managed-runtime`.

Then stop each role container that is still running with SIGTERM, never a
kill, and confirm exit code 0 for each (`docker wait`). Remove the
now-empty lock directory with `rmdir` only. A role that does not exit 0, or a
lock directory that is not empty, needs investigation, not deletion. Do not start the role containers with Compose yourself or
interpret automated tests as actual Docker Desktop acceptance.

### Credential-free inventory smoke test

The Delivery core CI sandbox-integration job exercises the actual local Docker
inventory adapter using the already-built runtime image. It verifies exact
repository scoping, refusal of retained containers (including exited ones),
drain timeout without mutation, and fail-closed behavior when Docker is
unavailable. Test containers have no network or credentials, and cleanup
removes only their explicit fixture IDs.

On a disposable trusted Linux Docker test host, with no real workload:

```sh
docker build -t air:egress-ci .
npm run build
AIR_RUNTIME_INVENTORY_INTEGRATION=1 node --test dist/src/delivery/adapters/local/docker-runtime-inventory.integration.test.js
```

The opt-in test uses the explicit `/var/run/docker.sock` daemon; ordinary
`npm test` skips it. This is not a live pilot or proof of host acceptance.

### Manage a running private pilot

From the same canonical target checkout, using the reviewed installed CLI
and the same OS account, use the immutable repository ID already configured
in the private role files (42 is an example):

```sh
air status 42
air logs 42
air down 42
```

These commands use only the private Unix control socket in the active
ownership directory. It is not mounted into any agent or exposed on TCP.
The request is bound to the repository ID and canonical checkout; another
checkout cannot control that runtime. No credentials or role files are
read by these three commands and no PID is trusted or signalled.

Status reports tracked startup/readiness/exit observations, not continuous
health or Docker inventory. Logs are the last 64 fixed lifecycle events
from the active supervisor, not persisted history, child stdout/stderr
or raw audit contents. Down acknowledges a cooperative stop request, not
completion. The original foreground command is authoritative for confirmed
drain and release of ownership. Repeated down requests to that supervisor
do not escalate. No containers or persistent state are deleted.

An existing ownership lock without a verified responsive socket means
control is unavailable; reconcile manually. An absent lock does not certify
that no containers remain. Do not delete a lock or socket as a recovery
shortcut. Unsupported Unix socket paths or permissions fail closed, not
back to PID signalling. Actual macOS/Docker Desktop acceptance remains #195.

## 1. Environment files

Create three files next to `compose.yaml` from the templates in `docker/env/`. They are git-ignored.

```bash
cp docker/env/air.env.example    .env.air
cp docker/env/poller.env.example .env.air.poller
cp docker/env/agent.env.example  .env.air.agent
chmod 600 .env.air .env.air.poller .env.air.agent
```

Requires Docker Compose 2.24 or later (`env_file` with `path:`).

| File | Contents | Used by |
| --- | --- | --- |
| `.env.air` | `AIR_REPOSITORY`, `AIR_OPERATOR_LOGIN`, `AIR_AGENT_LOGIN`, `AIR_DEPLOY_LOGIN`, `AIR_APPROVER_LOGINS`, `AIR_*_PUBLIC_KEY`, optional `AIR_STATE_ANCHORS`, `AIR_RUN_TTL_MS` | poller and agent |
| `.env.air.poller` | `AIR_GITHUB_TOKEN`, `AIR_OPERATOR_SIGNING_KEY`, optional `AIR_POLL_INTERVAL_MS`, `AIR_LEASE_MS` | poller only |
| `.env.air.agent` | `AIR_AGENT_TOKEN`, `AIR_AGENT_SIGNING_KEY`, `ANTHROPIC_API_KEY` | agent only |

Never put a signing key in `.env.air`: both containers read it.

## 2. Poller

```bash
docker compose up -d poller
docker compose logs -f poller
```

The cursor and `audit-poller.jsonl` live in the `air-poller-state` volume, so a restart does not replay or skip comments. Run one poller per repository. Its root filesystem is read-only, it runs as `node` with every capability dropped.

Verify the audit log:

```bash
docker compose run --rm --entrypoint node poller \
  dist/src/delivery/composition/agent-cli.js audit verify /var/lib/air/audit-poller.jsonl
```

## 3. Agent runs

One container per issue run:

```bash
docker compose run -d --name air-agent-42 agent 42
docker exec -it air-agent-42 tmux attach -t agent    # detach: Ctrl-b d
```

The entrypoint:

1. refuses to start unless `AIR_AGENT_TOKEN` belongs to `AIR_AGENT_LOGIN`;
2. clones `AIR_REPOSITORY` as the agent account and switches to `air/issue-42`. If that branch was pushed before, it continues it only when the branch's own changes leave `.claude/`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.mcp.json`, `.github/` and the AIR entry in `package-lock.json` as they were on the default branch; otherwise it stops and names the files. Anyone with write access can push that branch, and those files configure the session before the model reads anything. Review such a branch and remove the changes, or delete it;
3. runs `npm ci --ignore-scripts`, so no dependency script runs next to the agent's secrets;
4. starts Claude Code with the prompt `Take issue #42 …` (override with `AIR_AGENT_PROMPT`), with onboarding skipped, the checkout trusted and the API key from the environment accepted. With `AIR_AGENT_MODE=interactive` (the default) it runs in tmux; with `headless` it runs as described below.

### Headless runs

Set `AIR_AGENT_MODE=headless` in `.env.air.agent` for runs nobody watches, such as the ones the launcher starts (§4). In an interactive run, the first command Claude Code wants to confirm waits for a person who isn't there. A headless run differs in four ways:

- Claude Code runs as `claude -p … --permission-mode acceptEdits --max-turns $AIR_AGENT_MAX_TURNS` (default 200) and never prompts. A session still going after `AIR_AGENT_MAX_RUNTIME` (default `2h`) is stopped. It runs what the managed `permissions.allow` rules cover and refuses the rest: reading and editing files, `npx air`, `npm test` / `npm run` / `npm ci`, `node`, everyday `git` commands, `gh pr create|view|checks|diff|list`, `gh run view|list` and common shell tools. The deny rules still win, so a push to the default branch, a force push or an edit under `.github/` or `.claude/` stays refused.
- The prompt tells the agent nobody is watching, so it asks with `npx air block` instead of waiting.
- The session's transcript (`--output-format stream-json`) goes to the container log and to `claude-issue-<n>-<time>.jsonl` in the `air-agent-audit` volume.
- When the session ends for any reason (done, out of turns, crashed), `air-finish-run` closes the run. It asks `air gate <n> --check`:
  - **would pass**: it runs `air gate`;
  - **would reject**: it runs `air block`, with the gate's problems as the question, so an approver sees why the run stopped and can `/air unblock` for a new one;
  - **nothing to gate**: there is nothing to do.

  It acts as the agent and decides nothing the gate doesn't. No issue is left in a working phase with nobody on it.

Git pushes use `AIR_AGENT_TOKEN` through a credential helper that reads it from the environment; the token is never written to disk.

The container stops when the Claude Code session ends. Remove it with `docker rm air-agent-42`; anything not pushed is lost, which is intended. Each run writes its own audit log to the `air-agent-audit` volume (`agent-issue-<n>-<time>.jsonl`).

`docker/agent/managed-settings.json` makes Claude Code ignore the checkout's hooks, MCP servers and permission rules (`allowManagedHooksOnly`, `allowManagedMcpServersOnly` with an empty `allowedMcpServers`, `allowManagedPermissionRulesOnly`) and disables bypass-permissions mode. That is why the entrypoint can mark the checkout as trusted. It also adds deny rules the agent cannot change: no unclassified issue text, merges, reviews, releases, workflow runs, label edits, force pushes or edits under `.github/`. They catch mistakes; they are not a security boundary, because another spelling of a command is not denied ([Repository Hardening §4](security-hardening.md#4-agent-environment)). They back up branch protection; they do not replace it.

The managed settings also add AIR's own **Stop hook**, `air-stop-hook`. When Claude Code is about to end the session, it runs `air gate <issue> --check`. If the phase is working and the gate would refuse it, the hook returns the problems and Claude Code carries on with them. If the gate would pass, if there is nothing to gate (the agent blocked, or already moved the phase to waiting), or if the check fails, the session ends as usual. It sends the agent back at most `AIR_STOP_HOOK_MAX` times per run (default 3), so it can't keep a stuck session alive. It is a hint: the gate still decides.

Each container has a process limit, and the poller and agent have memory and CPU limits; raise the agent's in `compose.yaml` if a project's build needs more.

Claude Code is pinned in `docker/agent/Dockerfile` and `compose.yaml`. To build another version:

```bash
CLAUDE_CODE_VERSION=2.1.318 docker compose build agent
```

Before the first run, check the setup from this directory: `AIR_DOCTOR_TOKEN=$(gh auth token) npx --no air doctor`. It reads `.env.air` and the per-container files next to it, so it can tell whether each token belongs to its account and each signing key matches its public key ([Install](install.md), step 5).

### Experimental trusted push transport (#124)

The broker is a separate trusted process, not an agent command, and is **not**
started by normal Compose or the automatic launcher. For a local Linux Docker
host only, after reviewing the runtime boundary, build AIR from the trusted
default branch in a directory not writable or mounted by the agent. Start
the broker with an explicitly provisioned environment:

| Variable | Purpose |
| --- | --- |
| `AIR_REPOSITORY`, `AIR_PUSH_REPOSITORY_ID` | Exact repository name and immutable numeric ID |
| `AIR_PUSH_READ_TOKEN` | Separate repository-scoped read credential |
| `AIR_OPERATOR_PUBLIC_KEY` | Verifies the lite integrity checkpoint |
| `AIR_PUSH_APPROVER_PUBLIC_KEY` | Verifies independently signed push approvals; must differ from the operator key |
| `AIR_GITHUB_APP_ID`, `AIR_GITHUB_APP_INSTALLATION_ID`, `AIR_GITHUB_APP_PRIVATE_KEY_PEM` | Broker-only App credentials |
| `AIR_PUSH_SOCKET_DIR`, `AIR_PUSH_INGRESS_DIR`, `AIR_PUSH_QUARANTINE_DIR`, `AIR_PUSH_APPROVAL_DIR` | Four separate pre-created absolute directories, mode 0700, owned by the broker, under trusted ancestors |

```bash
# Only in the trusted broker process, with the above environment.
node dist/src/delivery/composition/trusted-broker-cli.js
```

No automatic environment file loading occurs. Do not put the read token,
App key, or installation token in a Compose env file or the launcher
environment. Never pass the operator's signing key to the broker or agent.
The broker binds a private `push.sock` (0600); there is no TCP listener.

From a different, credential-free launcher shell, the optional overlay
mounts only that socket file read-only, never its containing directory:

```bash
export AIR_PUSH_SOCKET_HOST=/absolute/trusted/socket/push.sock
export AIR_PUSH_REPOSITORY_ID=42 # replace with the real repository ID
docker compose -f compose.yaml -f compose.broker.yaml config --quiet
```

The overlay is for controlled transport testing, **not production activation**.
A manual agent run with these Compose files receives `AIR_PUSH_SOCKET=/run/air-push.sock`
and the repository ID. The socket must exist and the container's mapped UID
must match the broker socket owner. Do not relax 0600/0700 or mount a directory
to work around UID mappings. Recreate agent containers after a broker restart:
a single-file bind mount can retain the old socket inode.

The Docker smoke check exercises a real Unix socket from an unprivileged
container with a network-disabled broker and disposable credentials. It does
not publish to GitHub. The legacy agent token can still bypass the broker
with direct Git pushes; removing its Contents: write permission, provisioning
the initial issue ref, and a live end-to-end approval/publication exercise
remain required before this is a security boundary.

### Experimental trusted agent command transport (#124)

A separate trusted command process can now hold the agent's GitHub token
and Ed25519 signing key. It runs the existing AIR delivery use cases
(`context`, `start`, `report`, `block`, `gate`, `lenses` and `pr`) for one
explicit issue and repository ID. It is not an arbitrary shell, remote
filesystem reader, GitHub API proxy or approval endpoint.

`pr` opens the issue's PR with the agent token the broker holds: from the
published `air/issue-<n>` into the default branch, with a fixed title and an
`AIR-Issue: #<n>` line. An open PR for that branch is a no-op. Any other
existing PR, or a changed head during the request, is refused or needs
operator reconciliation. It never updates, approves or merges a PR, and the
agent process never sees the token.

In a trusted installed AIR artifact, outside the agent's checkout, supply
the normal agent configuration (`AIR_AGENT_TOKEN`,
`AIR_AGENT_SIGNING_KEY`, repository, service logins and public keys) plus:

- `AIR_AGENT_COMMAND_REPOSITORY_ID`: immutable numeric repository ID;
- `AIR_AGENT_COMMAND_ISSUE`: exact positive issue number;
- `AIR_AGENT_COMMAND_SOCKET_DIR`: pre-created canonical private directory
  (0700, broker-owned, under trusted ancestors);
- `AIR_AUDIT_LOG`: absolute path in trusted storage, one writer per file.

```bash
node dist/src/delivery/composition/trusted-agent-command-cli.js
```

Use a repository-scoped reporting token with Contents: read, not write.
Never export the broker's environment into the agent or launcher. Only
mount its `commands.sock` file (0600) into an isolated client, with matching
mapped UID, never the containing directory or the audit log. A credential-free
client can invoke, for example:

```bash
AIR_AGENT_COMMAND_SOCKET=/absolute/socket/commands.sock npx --no air gate 42 --check
```

When the socket variable is configured, the agent CLI does not load
environment files or fall back to direct API execution. Report and question
files are read on the client and sent as bounded inline text. The broker
rejects another issue, file flags, unknown commands, unknown report fact
fields and concurrent requests. A disconnect or failed reply may mean
execution occurred: reconcile issue state before retrying.

This is a tested command path. The opt-in broker-only service below uses it;
the legacy Compose agent still receives a token and signing key. Do not
mistake the legacy push overlay for an isolated run.

### Verified read-only checkout credentials (#124)

The trusted checkout credential runtime is a separate, in-memory provisioning
component. It does not load environment files, start containers, write token
files, or accept permissions/repository IDs from the agent. Configure a
dedicated checkout GitHub App (Contents: read; Metadata: read) and install it
only on the target repository. Keep its private key outside the agent, poller,
push broker, command broker, and launcher.

| Trusted provisioner variable | Purpose |
| --- | --- |
| `AIR_CHECKOUT_REPOSITORY_ID` | Exact immutable numeric repository ID |
| `AIR_CHECKOUT_APP_ID` | Dedicated checkout App ID |
| `AIR_CHECKOUT_APP_INSTALLATION_ID` | Checkout App installation ID |
| `AIR_CHECKOUT_APP_PRIVATE_KEY_PEM` | Checkout App private key, provisioner only |

`TrustedCheckoutCredentialRuntime` requests a single repository's
`contents: read` installation token. It verifies GitHub's issuance response
before returning the credential: exactly one matching numeric repository ID,
only Contents: read (plus implicit Metadata: read), a nonempty safe opaque
token, and expiry between 30 seconds and one hour plus one minute of clock
skew. Missing evidence, broader permissions, malformed data, and transport
failure return no credential. The publisher uses a separate fixed
Contents: write profile; the checkout path never calls that profile.

The provisioner returns the verified credential in memory; it has no CLI
that prints tokens. Do not put its key in `.env.air` or `.env.air.agent`.
Legacy containers explicitly refuse `AIR_AGENT_CHECKOUT_TOKEN`. No live
installation token has been issued or direct push denied in this test suite.

### Opt-in broker-only Docker agent (#124)

**Security upgrade:** the manual and queue launchers now require explicit
`AIR_BROKER_EGRESS_NETWORK` and `AIR_BROKER_EGRESS_PROXY`, backed by an isolated gateway-mode bridge and a trusted, running agent-profile CONNECT proxy. See
[the operator acceptance checklist](security-hardening-sprint.md) before running
this service. An internal bridge alone does not enforce the full egress policy.

Run from a **trusted AIR checkout**, never from the issue branch or inside
the agent. This is a standalone manual launch, not an overlay and not the
existing automatic launcher. Use a local Linux Docker daemon. Build the
trusted image first and install/build AIR on the host:

```bash
npm ci && npm run build
docker build -t air-agent:local docker/agent
```

Start separate trusted push and command brokers as described above. Provision
`air/issue-<n>` from the trusted base beforehand using the trusted branch
provisioner below and pin an AIR artifact
that supports both transports in the consumer lockfile. Configure the
checkout App variables above and these additional host variables:

| Variable | Purpose |
| --- | --- |
| `AIR_REPOSITORY`, `AIR_AGENT_LOGIN` | Target repository and local commit author |
| `AIR_PUSH_SOCKET_HOST` | Absolute canonical push.sock path (0600) |
| `AIR_AGENT_COMMAND_SOCKET_HOST` | Absolute canonical per-issue commands.sock (0600) |
| `AIR_BROKER_DOCKER_SOCKET` | Local Docker socket; defaults to /var/run/docker.sock |
| `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | Model credential for the agent |

Supply credentials through a trusted process environment, not shell history.
Use distinct private socket directories, trusted ancestors and matching
mapped UIDs for the provisioner, brokers and agent. The operator must bind
the command socket to the exact issue and both brokers to the same immutable
repository ID. Both listeners expose a bounded, read-only GET /v1/identity;
the host and mounted agent reject an unexpected broker kind, repository ID
or command issue. This is a configuration identity check, not cryptographic
attestation; the private socket ownership and trusted ancestors remain required.
Upgrade both brokers before starting the updated agent.
Use separate host environments for the checkout App and the other brokers.

```bash
node dist/src/delivery/composition/trusted-broker-agent-cli.js 42
```

The CLI checks both sockets, obtains a fresh verified checkout token, checks
the sockets again and starts only the `broker-agent` service from
`compose.broker-only.yaml`. Docker receives an explicit environment allowlist
and `--env-file /dev/null`; neither legacy env files nor the checkout App key
are inherited. No credential is placed in Docker command arguments. Only
the individual socket files are mounted read-only, not their parents, trusted
audit logs or the Docker socket. The unprivileged agent receives the
short-lived Contents: read token and model credential in its environment;
Docker administrators and code running as that agent can read them. Git uses
a credential helper referencing the token variable, not a token value in
Git config or a URL. The agent has no write token or signing key, and an
absent socket, missing issue branch or expired checkout credential stops
startup. No credentials are refreshed in place.

Do not start the Compose service directly with an operator-supplied token:
the entrypoint can check configuration and expiry, but only the trusted
issuer verifies the token's scope. A detached start does not prove the
session reached the task; inspect the container status and trusted broker
audit. Recreate the agent after either broker restarts. Automatic launch,
token renewal, migration of existing agents and a live consumer-repository
approval/publish test remain follow-up work for #124.

The broker-only queue composition reuses dispatch, recovery and status
publication with repository-scoped inventory. It expects trusted per-issue
sockets at `<commandSocketRoot>/issue-<n>/commands.sock`. New containers
carry `air.agent.broker-repository=<id>`; the legacy watchdog ignores them,
and the scoped watchdog ignores legacy and other repository containers.
Recreate older manual broker-only containers to apply the new labels.
There is no default cutover: use the explicit broker-only queue CLI with
exclusive queue ownership. CI uses local sockets and fake Git operations,
not real credentials.

### Opt-in command broker lifecycle service

From the trusted AIR build, run a **separate** command service process:

```bash
node dist/src/delivery/composition/trusted-command-broker-service-cli.js
```

Use the trusted command credential configuration above, without
`AIR_AGENT_COMMAND_ISSUE` or `AIR_AGENT_COMMAND_SOCKET_DIR`. Configure both
the service and broker-only queue launcher with these non-secret settings:

| Variable | Purpose |
| --- | --- |
| `AIR_COMMAND_SOCKET_ROOT` | Canonical owner-only (0700) directory for per-issue sockets |
| `AIR_COMMAND_CONTROL_DIR` | Separate canonical owner-only (0700) management directory |
| `AIR_COMMAND_BROKER_MAX` | Service only: maximum provisioned listeners (default 32) |

Use the same immutable repository ID for the service and checkout issuer.
Configure distinct private directories with trusted ancestors. Keep the
command token/signing key in the command service, and checkout credentials
in the separate queue launcher. Neither the management socket nor its
directory may be mounted in an agent. Only the issue command socket and
separate push socket are mounted.

Start the command service before the queue launcher:

```bash
node dist/src/delivery/composition/trusted-broker-queue-cli.js
```

#### Managed release queue (opt-in)

Once an approved release has both verified images published and the target
checkout has a matching `.air/runtime.json`, the trusted operator can use the
managed Compose path instead of a Compose file from the checkout. First
complete the host acceptance runbook, configure the isolated egress network
and separate trusted brokers as above, and explicitly pull the verified agent
**by digest** printed by `air docker verify` on the selected local Docker
daemon. Use an up-to-date authenticated `gh` CLI with read-only release and
registry access in the trusted host account; do not supply GH_TOKEN or
GITHUB_TOKEN to the checkout issuer.

From the target root, using the independently reviewed pinned AIR package
(not a package from an agent-controlled checkout), start the queue:

```sh
node node_modules/@air/delivery-core/dist/src/delivery/composition/trusted-broker-queue-cli.js \
  --managed air-images.json "$COMMIT"
```

The explicit managed mode reverifies release provenance and the local lock,
matches the configured target repository slug, verifies the isolated egress
network and local registry digest on the configured daemon, then writes a
private, temporary Compose snapshot from trusted code. It uses the lock's
project name and `--pull never`; there is no build or automatic pull and no
fallback to the checkout's Compose file on a managed failure. The existing
per-issue broker identity, credential issuance, queue ownership and egress
checks still run on dispatch/recovery. The snapshot contains no credentials
and is removed when the queue exits normally; after a hard kill a stale
temporary file may remain. It is not a security boundary against a malicious
same-UID process.

Do not run concurrent manual/managed queues for the same repository or
reuse another project's socket, queue or egress network. Repository-ID scoped
inventory is deliberately retained; the Compose project name alone does not
authorize a separate queue for the same repository. The separate trusted
services are still operator-managed, and this does not implement full
`air up` or establish host acceptance.

Under exclusive queue ownership, the launcher asks the owner-only
`lifecycle.sock` for an issue listener before checking both broker identities
and requesting a read-only checkout credential. The control request carries
only the configured repository and issue IDs, not credentials or paths.
A repeat verifies a listener owned by the current service; existing unknown
directories are never adopted. Unavailability, mismatch and capacity
exhaustion refuse dispatch and recovery without launching an agent.

The launcher and command service use management protocol v2: upgrade both
together (older management requests are refused). The launcher generates
a fresh launch attempt ID and acknowledges it only after Docker reports
a successful start, including recovery finishers. Lost acknowledgements,
failed or ambiguous launches retain the listener; a newer successful
attempt cannot erase earlier uncertainty.

Before dispatch or recovery, while holding the same exclusive queue
round lock, the launcher obtains a one-use snapshot marker and reads
the repository-scoped **all-container** inventory. A malformed or
unavailable inventory refuses the round; a stale or replayed snapshot
cannot retire a listener. Only a listener with confirmed launch evidence
and no remaining container for its issue can be retired. All container
states, including stopped agents and finishers, retain the listener.
No Docker containers are deleted automatically: an operator must
reconcile failed runs before pruning their containers. Do not use manual
launches or another queue for this repository/socket root concurrently.

Stop the queue launcher and quiesce all agents/finishers before
signalling the command service to stop; it closes management ingress
and drains owned listeners. Do not automatically restart it after a
crash: inspect stale directories and containers, and reconcile manually
before removing stale state. Unknown directories are never adopted or
deleted. Failed or ambiguous launch attempts may require operator
intervention to reclaim broker capacity. No live-run or default
activation is enabled by this change.

### Trusted initial issue branch provisioning

Before the broker-only agent starts, the trusted operator may explicitly
create the initial issue ref without exposing a write token to the agent.
Use the **trusted host** AIR artifact (never the issue checkout) and a
separate process environment with the push broker's repository configuration:

| Variable | Purpose |
| --- | --- |
| `AIR_REPOSITORY` | Repository full name |
| `AIR_PUSH_REPOSITORY_ID` | Exact numeric immutable repository ID |
| `AIR_PUSH_READ_TOKEN` | Repository-scoped Metadata, Issues and Contents: read |
| `AIR_GITHUB_APP_ID` | Publisher App ID |
| `AIR_GITHUB_APP_INSTALLATION_ID` | Publisher installation ID |
| `AIR_GITHUB_APP_PRIVATE_KEY_PEM` | Publisher App key, trusted process only |

Independently inspect the current default branch SHA as the operator, then
explicitly authorize initialization using that exact 40-character SHA:

```bash
node dist/src/delivery/composition/trusted-branch-provision-cli.js 42 <default-head-sha>
```

Replace the placeholder with the full reviewed SHA. The command verifies the
immutable repository ID, that the issue is open and not a pull request, and
the actual default branch head before obtaining a fresh, repository-scoped
Contents: write installation token. It rechecks repository identity, default
branch, issue state, pinned SHA and token expiry immediately before the
create-only GitHub request. The ref is derived as `refs/heads/air/issue-42`;
no arbitrary branch, base name, commit content or credential is accepted from
the agent. The command has no socket handler or agent CLI integration.

An existing issue ref at the same pinned SHA is a no-op; any different ref
head is refused. Concurrent creation, missing evidence, ambiguous network
failure or an unexpected response fails closed: inspect the remote ref
before retrying. No PATCH, delete, force push, reset or automatic retry.
The default branch or issue can change after the final read; creation is
pinned to the last verified default SHA, not an atomic transaction over
issue state and both refs. Subsequent updates still require the Push Broker's
independent exact-commit authorization. Opening a PR or launching a container
is not part of this command. No live GitHub ref is created by CI.

### Trusted issue pull request provisioning

After a broker-published commit is reviewed, a trusted operator may open
a PR without giving an agent any GitHub write permissions. Use a **separate**
GitHub App installed only on the target repository with Pull requests: write,
Contents: read, Issues: read and Metadata: read. Do not use the push or
checkout App key; configure only:

| Variable | Purpose |
| --- | --- |
| `AIR_REPOSITORY` | Target repository full name |
| `AIR_PR_REPOSITORY_ID` | Immutable numeric repository ID |
| `AIR_PR_APP_ID` | Dedicated PR App ID |
| `AIR_PR_APP_INSTALLATION_ID` | Dedicated PR App installation ID |
| `AIR_PR_APP_PRIVATE_KEY_PEM` | PR App key, trusted operator environment only |

Inspect the published issue head and default branch head independently,
then pass their exact full SHAs from the trusted host AIR artifact:

```bash
node dist/src/delivery/composition/trusted-pull-request-provision-cli.js 42 "$ISSUE_HEAD_SHA" "$DEFAULT_HEAD_SHA"
```

The issuer requests and verifies one repository's exact PR permission profile,
with no Contents: write, Issues: write or workflow permission. The command
derives the head as `air/issue-42`, reads the actual default base, verifies
repository identity, an open non-PR issue, both pinned SHAs and credential
expiry. It checks for **all** existing PRs from this head: exactly one matching
open PR is a no-op; closed, conflicting or multiple PRs require operator
review. It uses only the create-PR operation, with a fixed issue reference
and title: no agent-controlled body, merge, ref update, PR update or retry.
The PR is not an approval to merge. It is a regular PR so the tool does not
depend on availability of draft PRs in private repositories.

GitHub create-PR accepts branch names, not conditional head/base SHAs.
There is no atomic check-and-create across those refs and issue state.
The command rechecks both refs and issue before the POST, validates the
returned PR, reads it back, rechecks the refs and lists PRs again. If the mutation fails,
the response is uncertain, or state differs afterward, it returns
`reconcile-required`: a PR may already exist. Inspect it as the operator;
never retry blindly or automatically close a PR. Use rulesets and controlled
branch writers, with no auto-merge or privileged untrusted PR CI: a later
push can change a PR head even after successful validation. This manual
command cannot establish an independently signed push approval; the existing
push broker remains responsible for publication and the regular gate/review
policies remain responsible for merging. No live PR is opened by CI.

## 4. Automatic agent runs

The poller can request an agent run when an approver's command makes a phase ready, and a separate `air-launcher` process starts it ([ADR-0011](../architecture/adr/0011-agent-execution.md) §3–4).

Launched runs have nobody attached, so set `AIR_AGENT_MODE=headless` in `.env.air.agent` (§3). Otherwise each run waits at its first permission prompt until someone attaches.

**Watchdog.** A headless run closes itself, but a container killed from outside never gets that far, for example one stopped for using too much memory, or one the host stopped. Each round, the launcher looks for agent containers that exited with an error and starts one finisher for each: `air-agent --finish <issue>`, labelled `air.agent.finishes=<run>`. The finisher clones the default branch, installs AIR from its lockfile and runs `air-finish-run`, without Claude Code. It closes the run with `air gate` or `air block` like any headless run. The launcher still holds no AIR key, because the finisher uses the agent's credentials from `.env.air.agent`. A finisher is never finished itself, and a run gets at most one while its container is kept. The launcher logs `#<n> <run> died: finishing (exit 137)`.

1. Choose the phases in `.env.air.poller` and restart the poller:

   ```bash
   AIR_AGENT_LAUNCH_PHASES=requirements,design,build,review
   ```

2. Create the queue directory the poller writes to, owned by your user:

   ```bash
   mkdir -p .air/launch
   ```

3. Run the launcher on the host, next to `compose.yaml`, with no AIR tokens or keys in its environment (it refuses to start otherwise):

   ```bash
   npm ci && npm run build
   AIR_AGENT_MAX=2 node dist/src/delivery/composition/launcher.js
   ```

What happens:

- `/air initialize` or `/air advance build` is applied → the poller writes `.air/launch/<issue>-<phase>.json` and audits `agent-launch`.
- The launcher sees it within `AIR_LAUNCH_INTERVAL_MS` (5 s) and runs `docker compose run --detach --name air-agent-<issue>-<phase>-<time> agent <issue>`, with labels `air.agent.issue` and `air.agent.phase`.
- At most `AIR_AGENT_MAX` agent containers run at once (default 2), and one per issue: a request for an issue whose container is still running waits until it stops.
- A container that cannot start leaves `<issue>-<phase>.json.failed` with the error; nothing is retried automatically.

Choose a model per phase, and a stronger one for high-risk issues ([ADR-0013](../architecture/adr/0013-agent-roles.md)), in the launcher's environment:

```bash
AIR_AGENT_MODELS=default=claude-sonnet-5-5,requirements=claude-fable-5-2,build=claude-opus-5-5,high-risk=claude-opus-5-5
```

`high-risk` wins whenever the newest trusted requirements report says `"risk":"high"`; then the phase; then `default`. The launcher passes the model to the container as `ANTHROPIC_MODEL`; unset means Claude Code's default. For a run started by hand: `docker compose run -d -e ANTHROPIC_MODEL=claude-opus-5-5 --name air-agent-42 agent 42`.

Only trusted transitions count: a ready label set by hand, a replayed command, or a deployment event never launches anything. Phases made ready by the deploy workflow (`accept`, `observe`) are not launched by the poller. The launched agent still has to pass `air start`, which checks the state again.

Attach to a run as before: `docker exec -it air-agent-42-build-<time> tmux attach -t agent`; list them with `docker ps --filter label=air.agent.issue`. Stopped containers stay for their logs: `docker container prune --filter label=air.agent.issue`.

The launcher needs the Docker API, which is root-equivalent on the host: prefer rootless Docker or Podman (`AIR_DOCKER=podman`). It reads `.env.air.agent` only through `docker compose`, and never holds the operator's key.

## 5. Console

A read-only page on `http://localhost:7420/` ([ADR-0012](../architecture/adr/0012-read-only-console.md)):

- **Board**: every open issue with AIR state, by phase, with a warning on any state AIR did not write or cannot verify, and *where the time goes*: waiting on people versus agent work, time per phase, lead time and throughput ([ADR-0015](../architecture/adr/0015-delivery-flow-metrics.md)).
- **Needs you**: what waits for an approver, most urgent first (repairs, then agent questions, then approvals), each with the exact `/air` command to post and a link to the issue.
- **Issue** (`/issues/<n>`): the state and why it is or is not trusted, phase progress, the newest signed report of each phase (with risk, recommendation and review lenses), a timeline of signed state changes and agent records (entries that do not count are marked), where its time went, this issue's agent runs, and the next command.
- **Agents & audit**: agent containers with their attach command, the launch queue, failed launches, and the poller's audit log with its hash chain checked.

```bash
cp docker/env/ui.env.example .env.air.ui && chmod 600 .env.air.ui   # add a read-only token
docker compose --profile ui up -d ui
```

The console holds one read-only token (Issues: Read, Metadata: Read) of a person or a reader account. It refuses a token of `air-bot`, `air-agent` or the deployer, and refuses to start with any AIR signing key or service token in its environment. It never posts: copy the command and post it in the issue as yourself, so the approval is yours.

It listens on `127.0.0.1` only, answers only `GET`/`HEAD`, rejects requests for other host names, and serves no scripts. It reads the audit log and the launch directory through read-only mounts; agent runs come from a snapshot `air-launcher` writes after each round, so the console has no Docker access and shows a stopped container as stopped after the launcher's next round (`AIR_LAUNCH_INTERVAL_MS`, 5 s). The UI treats missing, malformed, future-dated, or more-than-60-second-old snapshots as unknown rather than as zero running agents; it hides attach commands and current agent badges until the next fresh snapshot. Attach commands are offered only for running containers with valid names. Raw launch and infrastructure errors are not included in the console; inspect failures through the local operator workflow. Trust is checked again on every refresh (`AIR_UI_REFRESH_MS`, 30 s): two GitHub API calls per open AIR issue, plus one per recently closed issue in the flow sample (at most 20).

Without Docker: `npm run build && node dist/src/delivery/composition/console.js --env-file .env.air.ui` with the repository, logins, `AIR_OPERATOR_PUBLIC_KEY`, `AIR_AGENT_PUBLIC_KEY` and `AIR_UI_TOKEN` in that file only.

## 6. Without Docker

The host workflow in [Local runtime](local-runtime.md) still works and suits development, but the agent then sees your machine's credentials. The Stop hook isn't installed there. `npx air gate <issue> --check` works anywhere, and a project can add it as a Stop hook of its own.

## Limits (see ADR-0011)

- The agent runs interactively in tmux: an automatically launched agent waits at Claude Code's first permission prompt until someone attaches. A headless mode with an allow-list is not built yet.
- Network egress is not restricted. Restrict it in your Docker network or firewall to `github.com`, `api.github.com`, `registry.npmjs.org` and `api.anthropic.com` if you can.
- Never mount `/var/run/docker.sock` into either container.

### Lite mode security pilot

Set the required integrity configuration on the trusted poller, command broker,
push broker and check runner only. Use a common operator-owned checkpoint
directory and do not expose it to the agent container. See the
[security pilot acceptance checklist](security-hardening-sprint.md#lite-integrity-watchdog-and-first-live-test).
The legacy Docker launcher is not a supported lite runtime.
