# Security hardening: operator acceptance

This change does not authorize a production cutover or legacy credential use.
It adds separate defense-in-depth controls; none replaces GitHub authorization.

| Issue | Implemented | Remaining acceptance |
|---|---|---|
| #110 | Regular bounded files; registry-only dependency inputs; read-only preparation; no-network checks; detached child cleanup; isolated registry proxy | Run Docker CI; repeat isolation tests on actual operator host |
| #112 | Separate CONNECT-only allowlist proxies, isolated bridges without bridge-host IP, static proxy IP and profile preflight; private/reserved IP rejection; adversarial probes | Validate actual host Docker/firewall and credentialed model/checkout flows; independent network perimeter and allowed-service data policy |
| #113 | High/critical npm audit gate; tested-main release provenance; tag object recheck; package archive validation in PR and release CI with negative regression fixtures; signed audit prefix checkpoint | Protect main and release tags from unauthorized creation/update/deletion; store checkpoints externally, rotate independent key; run real release |
| #91 | Init and doctor report ownership from GitHub metadata; personal-repository warning and install/demo guidance; unknown if not available; no default cutover | Install scoped checkout/PR/push Apps, verify repository ID, permissions and token expiry against disposable target; personal-repo legacy PAT limitations must not be treated as strong isolation |
| #92 | Additional sandbox and audit controls | Live lite run including failed checks, restart/recovery, watchdog/credential expiry and independent audit verification |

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
the GitHub checkout hosts and `api.anthropic.com`. Direct HTTP, other ports,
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
