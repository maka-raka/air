# Security hardening: operator acceptance

This change does not authorize a production cutover or legacy credential use.
It adds separate defense-in-depth controls; none replaces GitHub authorization.

| Issue | Implemented | Remaining acceptance |
|---|---|---|
| #110 | Regular, bounded dependency files; exact validated bytes staged; read-only preparation root; non-root checks; network-none negative test | Real Docker CI; verify detached-process cleanup and dependency network restrictions on trusted host |
| #112 | Broker-only launcher requires explicitly configured internal IPv4 Docker network and proxy; validates network before obtaining/using checkout credential | Independently provision proxy with hostname allowlist and deny private/loopback/link-local/metadata addresses, DNS bypass and redirects; enforce host firewall; test IPv4/IPv6, DNS, proxy bypass and proxy failure |
| #113 | High/critical npm audit gate; tested-main release provenance; tag object recheck; package archive validation; signed audit prefix checkpoint | Protect main and release tags from unauthorized creation/update/deletion; store checkpoints externally, rotate independent key; run real release |
| #91 | Doctor reports personal/organization ownership from GitHub metadata, warns for personal repositories, unknown if not available; no default cutover | Install scoped checkout/PR/push Apps, verify repository ID, permissions and token expiry against disposable target; personal-repo legacy PAT limitations must not be treated as strong isolation |
| #92 | Additional sandbox and audit controls | Live lite run including failed checks, restart/recovery, watchdog/credential expiry and independent audit verification |

## Broker network upgrade

The standalone broker-only path now requires both environment variables
`AIR_BROKER_EGRESS_NETWORK` (name of a trusted external Docker **internal** bridge,
IPv6 disabled) and `AIR_BROKER_EGRESS_PROXY` (explicit HTTP proxy URL with port,
no credentials). Both the manual and queue launch paths use the same preflight.
Provision the proxy outside the agent with only the necessary uplink access.
Do not attach an untrusted container to a second network. Do not reuse the
legacy Compose files.

An internal bridge and proxy variables are not an end-to-end egress firewall:
an agent can ignore environment variables, attempt DNS or access bridge-host
services. Do not enable the broker-only production path without the independent
host and proxy restrictions and adversarial checks above. Dependency preparation
still uses Docker bridge networking and requires separate egress enforcement.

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
