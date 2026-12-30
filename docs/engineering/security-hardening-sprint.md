# Security hardening: operator acceptance

This change does not authorize a production cutover or legacy credential use.
It adds separate defense-in-depth controls; none replaces GitHub authorization.

| Issue | Implemented | Remaining acceptance |
|---|---|---|
| #110 | Regular bounded files; registry-only dependency inputs; read-only preparation; no-network checks; detached child cleanup; isolated registry proxy | Run Docker CI; repeat isolation tests on actual operator host |
| #112 | Separate CONNECT-only allowlist proxies, isolated bridges without bridge-host IP, static proxy IP and profile preflight; private/reserved IP rejection; adversarial probes | Validate actual host Docker/firewall and credentialed model/checkout flows; independent network perimeter and allowed-service data policy |
| #113 | High/critical npm audit gate; tested-main release provenance; tag object recheck; package archive validation in PR and release CI with negative regression fixtures; signed audit prefix checkpoint | Protect main and release tags from unauthorized creation/update/deletion; store checkpoints externally, rotate independent key; run real release |
| #91 | Init and doctor report ownership from GitHub metadata; personal-repository warning and install/demo guidance; unknown if not available; no default cutover | Install scoped checkout/PR/push Apps, verify repository ID, permissions and token expiry against disposable target; personal-repo legacy PAT limitations must not be treated as strong isolation |
| #92 | Signed main integrity checkpoint and fail-closed poller, command, push and check admission; legacy agent/launcher disabled in lite | Verify actual scoped credentials, failed checks, restart/recovery, watchdog, expiry and independent audit verification; independent signed check result still open |

## Isolated egress infrastructure

Requires a trusted Linux Docker Engine supporting the internal bridge
`isolated` gateway mode (Docker Engine 28+). AIR fails closed if this
topology is absent, the proxy is not attached/running, or the profile is wrong.
The broker-only and dependency-preparation paths must use distinct networks
and proxy profiles. The standalone operator setup is explicit; it does not
modify the legacy stack or the host firewall.

Build the trusted image from reviewed AIR code, then choose unused private
subnets (example only; check for conflicts with host networks):

```sh
docker build -t air:local .
bash docker/egress/start.sh air-agent-egress 172.30.42.0/24 172.30.42.2 agent air:local
bash docker/egress/start.sh air-registry-egress 172.30.43.0/24 172.30.43.2 registry air:local

export AIR_BROKER_EGRESS_NETWORK=air-agent-egress
export AIR_BROKER_EGRESS_PROXY=http://172.30.42.2:3128
export AIR_SANDBOX_EGRESS_NETWORK=air-registry-egress
export AIR_SANDBOX_EGRESS_PROXY=http://172.30.43.2:3128

bash docker/egress/smoke.sh air-agent-egress 172.30.42.2 air:local agent
bash docker/egress/smoke.sh air-registry-egress 172.30.43.2 air:local registry
```

The proxy accepts only HTTPS CONNECT on port 443 to exact profile hostnames.
It resolves IPv4 itself, denies private/reserved responses (including mixed
DNS answers), and connects to the already checked IP without re-resolution.
The registry profile allows only `registry.npmjs.org`; the agent profile adds
the GitHub checkout and release-asset hosts and `api.anthropic.com`. Direct HTTP, other ports,
and non-allowlisted destinations fail closed. Agent and preparation containers
receive a static proxy IP and no external DNS server; the checks themselves
still run with no network. Dependency preparation has no ambient credentials
or npm lifecycle scripts and rejects alternate root dependency sources, npm
overrides, and workspaces (these are not yet supported by the sandbox).

The Docker smoke probe checks missing default route, direct TCP failure, DNS
denial, forbidden CONNECT and allowed registry CONNECT. This is not a general
host firewall or content-inspecting TLS gateway. CONNECT tunnels may carry
arbitrary traffic to approved IPs; shared hosting, trusted service misuse,
allowed-service exfiltration and cross-agent communication on a shared
network remain separate concerns. Restrict Docker administration, independently
enforce operator-host/metadata access and review actual DNS/firewall behavior
before production. A compromised Docker host is outside this trust boundary.
Use separate per-tenant networks if agents cannot trust each other.

Removal, once no agents/checks are running:

```sh
docker rm -fv air-agent-egress-proxy air-registry-egress-proxy
docker network rm air-agent-egress air-registry-egress
```

### Docker-first host acceptance (first stage)

Docker Desktop on macOS is a candidate runtime, not yet an accepted host.
The Docker engine must provide the same isolation as the Linux test host.
First, run the following credential-free probe from a **reviewed AIR checkout**
against the Docker context you intend to use. Do not run it in a repository
controlled by an untrusted agent. Build the reviewed image first (or supply a
verified local immutable image); select unused private subnets.

```sh
docker build -t air:local .
bash docker/egress/host-acceptance.sh air:local \
  172.30.52.0/24 172.30.52.2 172.30.53.0/24 172.30.53.2
```

The script records client platform and engine/Compose versions, creates two
disposable networks with unique names, exercises both proxy profiles including
direct cross-profile connection denial, and removes only its own resources.
No GitHub or model credentials are required. The test uses public registry DNS
and HTTPS for its allowed-connect control; network or DNS failures are failures,
not passes. Use explicit, non-overlapping, unused subnets. On a hard kill or
daemon outage, inspect the uniquely named resources before manually removing
only the failed test's resources.

A PASS is **only an egress probe result**. It does not establish macOS host
service isolation, live broker socket/UID compatibility, actual sandbox
isolation or credentialed delivery. Those checks, including the rest of this
runbook, remain mandatory. Record sanitized host results in #195 and #112;
do not use real credentials before the remaining checks pass. A failed or
unsupported host must not fall back to legacy mode or relaxed network rules.

## Signed audit checkpoints

On the trusted operator host, after the build, use a dedicated Ed25519 key
(not the agent key). Keep the private key and latest signed checkpoint in
independent restricted storage. Do not accept a checkpoint supplied by the agent.

```sh
umask 077
openssl genpkey -algorithm ED25519 -out audit-private.pem
openssl pkey -in audit-private.pem -pubout -out audit-public.pem
node dist/src/delivery/composition/trusted-audit-checkpoint-cli.js sign run-42 audit.jsonl audit-private.pem > checkpoint.json
node dist/src/delivery/composition/trusted-audit-checkpoint-cli.js verify run-42 audit.jsonl audit-public.pem checkpoint.json
```

A valid signature binds log ID, entry count and last hash at signing time.
Verification accepts valid appended entries, rejects truncation and prefix
rewrites. A signature cannot detect events omitted before signing, or deletion
of entries newer than the latest independently retained checkpoint.


## Lite integrity watchdog and first live test

Use a disposable private repository with a small locked npm project, synthetic
data, no production credentials or deploy workflows. Use the trusted
broker-only path, not the legacy agent/launcher or demo mode. Configure the
repository-scoped credentials and operator/agent identities separately. Follow
the isolated egress setup above and the broker-only setup in [Docker](docker.md).

Before starting the poller, review the exact remote main revision independently.
On the trusted Linux operator host, create a dedicated owned directory:

```sh
install -d -m 0700 /absolute/trusted/air-integrity
export AIR_MODE=lite
# Replace with the independently reviewed 40-character main SHA:
export AIR_LITE_TRUSTED_HEAD='REPLACE_WITH_REVIEWED_SHA'
export AIR_LITE_INTEGRITY_FILE=/absolute/trusted/air-integrity/checkpoint.json
```

Set the same mode, baseline, checkpoint path and operator public key on the
trusted command/push brokers and air-check. The poller is the single writer;
read-only trusted consumers must be able to read the same directory as the
same OS user (mount the directory, not the atomically replaced file, if using
containers). Never expose this directory or the operator key to agents.

With the managed pilot (`air up --pilot`), skip the directory and the
`AIR_LITE_INTEGRITY_FILE` export: the checkpoint lives on the project's
`integrity` volume, written by the poller and mounted read-only in the brokers
([ADR-0018](../architecture/adr/0018-containerized-trusted-runtime.md)). Set
the mode, baseline and operator public key in the role files.

AIR checks the immutable repository ID, main ref and exact first-parent
transitions against merged PRs merged by the single configured human approver.
Use squash or merge commits; multi-commit rebase is intentionally not supported.
More than 100 unseen transitions fail closed. An unapproved observed transition
latches the signed checkpoint, including across restarts. GitHub links a merge
commit to its PR a few seconds after the merge. Until it does, a new head
counts as pending: operations are denied but nothing latches. The poller checks
again on the next round. If the evidence is still missing five minutes after
the first pending observation since the last verified revision, the
checkpoint latches. Changing the head again does not restart that period. Missing, invalid,
blocked or stale checkpoints deny broker commands, pushes and check status
publication. A temporary GitHub error also denies operations. Do not reset a
latched checkpoint automatically: stop the services, isolate the environment,
archive logs and checkpoint independently, investigate, and only then decide
whether to bootstrap a reviewed baseline again.

Pilot acceptance (record results before closing the issues):

- [ ] Run both egress smoke probes on the actual host; check agent environment
  and mounts contain no operator, push or checkout-App private keys.
- [ ] Verify scoped App permissions, repository ID and token expiry; start
  poller and confirm a healthy signed checkpoint before launching a task.
- [ ] Submit one synthetic issue; observe approved agent edits, branch-only
  push, failing air-check then passing air-check, and human-approved merge.
- [ ] Restart trusted processes and verify the approved main advance survives.
- [ ] In the disposable target only, deliberately make an unapproved main change;
  verify poller, command broker and push broker deny work and that restoring
  the ref does not clear the latch.
- [ ] Verify independently retained signed audit checkpoint and document
  credential revocation, cleanup and recovery.

This is an observed integrity watchdog, not a GitHub branch protection rule.
It cannot detect a ref change reverted between observations, or make an atomic
transaction across GitHub APIs. Host compromise or deletion/rollback of the
trusted local checkpoint is outside its boundary. Manual launch against an
existing socket is not a substitute for broker admission. The operator check
status is not yet independent signed check evidence. Release tag protection,
independent audit retention, live credential verification and actual pilot
results remain production acceptance gates. Do not use production data or
credentials until these are resolved.


## End-to-end evidence binding

Build and review reports must carry the exact full PR head SHA (`headSha`).
The production poller, gate and project check accept evidence only for a PR
whose source and target repository IDs match the configured repository,
whose branch is `air/issue-<issue>`, and whose base is the default branch.
Reports without the new field must be reissued after reviewing the actual
revision. A changed head invalidates the report; do not copy an old review
verdict to a new SHA. Agent-signed review reports are authenticated claims,
not independent proof that a model actually ran a review.

Lite check results use the operator signing key (domain-separated Ed25519)
and a signed immutable issue comment, with the SHA, PR, command digest,
outcome and run nonce. The most recent operator air/check status must point
to the exact signed comment digest. A status alone cannot open the gate.
Keep the check command in trusted operator configuration: `npm test` is a
suitable fixture; do not run npm ci in the network-none read-only check.
The project's own pin of AIR, the attested release tarball from
[install.md](install.md), is left out of the sandbox dependency install: the
check does not need AIR. Every other dependency must still resolve from the npm
registry with sha512 integrity (#269).
Do not expose the operator signing key to the agent or sandbox. Configure
`AIR_AGENT_AUTH_MODE=broker-only` for the lite doctor; it now requires one
approver, no demo or deployment identity, and an explicit baseline.

These checks do not provide an atomic transaction across remote APIs or
independent review of agent claims. The legacy standard-mode path is not a
broker-only security boundary. Actual token scopes, tag ruleset, independent
audit checkpoint storage and live host validation remain pilot acceptance.
