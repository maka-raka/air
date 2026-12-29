# AIR development handoff

Checkpoint: 2026-12-22. Repository baseline observed before this documentation
change: [main at PR #186](https://github.com/maka-raka/air/commit/5bfcb7435fe6ac6a8f7bbf7eaa2ed0324f75e506).
This file is a dated handoff, not live health or authorization.

## 2026-12-29 checkpoint

- Observed [main after PR #245](https://github.com/maka-raka/air/commit/1fad4aee6b901e5953f83aaef935fd4c7561f055)
  (package version 0.5.0-rc.3). Push CI succeeded:
  [Delivery core](https://github.com/maka-raka/air/actions/runs/52480836313),
  [Docker images](https://github.com/maka-raka/air/actions/runs/52480836245),
  [Security scan](https://github.com/maka-raka/air/actions/runs/52480836317).
- ADR-0018 step 5 merged (PRs #239-#243): `air up --pilot` runs the roles as
  containers, role files hold no host paths and the fork-based runtime is
  removed. #241 stages secrets outside the per-run lock because Docker
  Desktop refuses bind mounts beneath a removed and recreated directory.
- `v0.5.0-rc.3` is published as a pre-release ([Release run](https://github.com/maka-raka/air/actions/runs/52506391333)).
  [Docker distribution](https://github.com/maka-raka/air/actions/runs/52509451997)
  ran after the `docker-release` environment approval and attached
  `air-images.json`. Both images are linux/amd64 and linux/arm64 indexes;
  their attestations verified against `docker-distribution.yml` on main at
  the tagged commit.
- Open PR #246 (fast-check 5) supersedes Dependabot #192; its PR CI passed.
- Next: ADR-0018 step 6, live acceptance of the contained runtime on Docker
  Desktop and Linux. It needs a private disposable target repository
  (admission refuses public targets), scoped push and checkout GitHub Apps,
  and role files completed after `air onboard --prepare`.
- Credential-free coverage is limited to volume initialisation and the push
  broker; live host acceptance, scoped credential verification and the
  operator acceptance checklist remain unverified.

## 2026-12-24 checkpoint

- Observed [main after PR #226](https://github.com/maka-raka/air/commit/1fdf620212ae61ab191e949f93d4eb01f5851ec6).
  Push CI succeeded: [Delivery core](https://github.com/maka-raka/air/actions/runs/51637225421),
  [Docker images](https://github.com/maka-raka/air/actions/runs/51637225451),
  [Security scan](https://github.com/maka-raka/air/actions/runs/51637225518).
- Managed foreground pilot startup, status/logs/down, runtime doctor,
  role scaffold and guided onboarding are implemented; the read-only console
  now distinguishes unknown agent inventory from a fresh empty snapshot.
- Next bounded verification: #227, real Docker inventory smoke coverage
  without credentials. This does not replace the operator acceptance checklist.
- Release/tag approval, scoped credential verification and live disposable
  repository pilot on the actual operator host remain unverified here.


## Resume in Codex

Read [AGENTS.md](AGENTS.md) first, then [GOALS.md](GOALS.md),
[ROADMAP.md](ROADMAP.md), [architecture playbook](docs/engineering/architecture/playbook.md)
and the operator-acceptance runbook. The source and current GitHub state take
precedence over dated summaries. Start with read-only discovery; propose the
next bounded task before changing code.

## Last observed state

- Package version: 0.5.0-rc.1; intended release tag did not resolve at checkpoint.
  No release publication, tag protection or live host acceptance was verified.
- PR #185 added sandbox/egress hardening, release validation, signed audit
  checkpoints and lite integrity/watchdog controls.
- PR #186 added exact repository/issue/branch/PR/head binding, operator-signed
  lite check evidence, stale evidence rejection and preflight hardening.
- Push CI on the baseline: [Security scan](https://github.com/maka-raka/air/actions/runs/50825359467),
  [Delivery core](https://github.com/maka-raka/air/actions/runs/50825359026),
  [Docker images](https://github.com/maka-raka/air/actions/runs/50825359301) all
  returned success. This is not evidence of a live pilot on an operator host.
- Open issues observed: #7, #24, #91, #92, #98, #110, #112, #113, #148.
  No open PR was returned at checkpoint. Re-query before relying on this list.
- Next priority: verify repository rules and public-release sign-offs, prepare
  the disposable target, and run the broker-only lite acceptance flow.

## Source-of-truth map

| Topic | Source |
| --- | --- |
| Product | [README](README.md), [GOALS](GOALS.md) |
| Architecture | [arc42](docs/architecture/arc42.md), [LikeC4](docs/architecture/likec4/), [ADRs](docs/architecture/adr/), [model](architecture/model.json) |
| Engineering rules | [AGENTS](AGENTS.md), [CONTRIBUTING](CONTRIBUTING.md), [playbook](docs/engineering/architecture/playbook.md), [ESLint](eslint.config.mjs) |
| Runtime and install | [install](docs/engineering/install.md), [local runtime](docs/engineering/local-runtime.md), [Docker](docs/engineering/docker.md) |
| Security/pilot | [hardening](docs/engineering/security-hardening.md), [operator acceptance](docs/engineering/security-hardening-sprint.md), [first run](docs/engineering/first-run.md) |
| Release | [checklist](docs/public-release-checklist.md), [release workflow](.github/workflows/release.yml) |
| Verification | [package scripts](package.json), [delivery CI](.github/workflows/delivery-core.yml), [security scan](.github/workflows/security-scan.yml) |

When legacy instructions conflict with the newer broker-only lite runbook,
stop and reconcile them before use. In particular, the legacy/demo path is
not a safe substitute for the lite pilot. Do not infer runtime support from
the availability of an AI coding tool on the development laptop.

## Local development

Use Node 24+ (see package.json). From a reviewed checkout; do not overwrite an
existing dirty worktree:

```sh
git status --short
git fetch origin --tags
node --version
npm ci --ignore-scripts --no-audit --no-fund
npm run quality:check
```

Run this in a development checkout without production credentials. The
quality suite executes repository-controlled code: review the checkout and
run untrusted changes only in a suitably isolated environment. A real AIR
sandbox/egress pilot additionally needs the Linux Docker environment described
in the runbook; ordinary desktop containers or local tests alone do not prove
that boundary.

Start Codex in the repository with: "Read AGENTS.md and HANDOFF.md, verify the
current repo and CI state, then propose the next safe milestone from ROADMAP.md.
Do not modify files, create credentials or publish anything until the scope is
agreed."

## Portable context and privacy

This repository is public. Transfer only publishable product/engineering
decisions, not chat transcripts, private identifiers, personal notes,
credential files, keys, logs, local machine paths or authentication state.
Install/authenticate local Codex and GitHub separately. Keep secrets outside
version control and grant only the permissions needed for the disposable
pilot. The runtime configuration is separate from Codex development settings.

Maintain this file after milestone changes: date, checked SHA, linked CI,
verified outcomes, remaining risks and next approved action. Never claim
unobserved success; preserve actual evidence in the relevant issue.
