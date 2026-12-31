# Changelog

Changes that affect projects using AIR. Versions follow semver; before 1.0 a minor version may break.

## 0.5.0-rc.9 (2026-12-31)

Release candidate in which the managed runtime keeps the agent's exact commit for review and lets the operator approve it from the host ([ADR-0019](docs/architecture/adr/0019-contained-push-approval-and-pr-provisioning.md), #251). It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. The push broker does not open the pull request yet; open it with the trusted PR provisioner as before.

### Breaking

- **Push approvals have their own key.** The push broker no longer accepts push approvals signed with the operator key, which the long-running poller holds. Before the next `air up`, each managed role directory needs:
  - a private `push-approver.env` (mode `0600`) holding only `AIR_PUSH_APPROVER_SIGNING_KEY`;
  - `AIR_PUSH_APPROVER_PUBLIC_KEY` in `push.env`.

  Generate the pair with `npx --no air keygen push-approver`; `air onboard --prepare` generates it for a new directory. The check refuses a missing or mismatched approver file, the private key in any role file, and an approver public key equal to the operator or agent key. The non-contained `push-approval-cli` now reads `AIR_PUSH_APPROVER_SIGNING_KEY` and `AIR_PUSH_APPROVER_PUBLIC_KEY` (#274).

### Added

- **The push broker holds a validated commit until it is approved.** `air push` without an approval no longer loses the agent's exact commit. The broker validates it fully against the remote, without a write credential, and keeps the bundle with a rendered review in its quarantine volume:
  - one held commit per issue, and a new push replaces it;
  - at most 8 in total;
  - each held for 24 hours.

  `air push` then exits 3 and the agent blocks the build naming both SHAs. Every few seconds the broker publishes a held commit whose exact tuple has a valid approval, after repeating every check. A commit that changes a protected path is still refused, never held (#276).
- **`air push-review` and `air push-approve`.** From the operator host, with the same first three arguments as `air up`:
  - `air push-review` prints the held tuple and the commits, stat and patch, labelled untrusted with control characters escaped. `--export` writes the bundle to a new file for a separate clone.
  - `air push-approve` approves exactly the held tuple. It checks the operator, issue and remote head on GitHub, signs on the host and hands the record to a one-shot container, then reports the broker's outcome.

  Both commands run one-shot containers from the verified runtime image, with no network and no secret, on the project's existing volumes (#277).

### Changed

- The `air-delivery` skill's build step: with a push broker, run `air push` and, when it exits 3, block naming both SHAs instead of waiting for an approval first. Run `npx --no air templates --check` to see whether your installed skill is behind.

## 0.5.0-rc.8 (2026-12-30)

Release candidate that lets `air-check` run on projects that pin AIR as the install guide says, so the lite gate can pass in the managed pilot (#195). It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. Exact-commit approval in the managed runtime is still a manual operator step (#251).

### Fixed

- **`air-check` accepts the project's pin of AIR.** The check sandbox installs dependencies from the npm registry only, so it used to refuse every project that pins AIR as an attested GitHub release tarball, as [install.md](docs/engineering/install.md) describes. That pin is now left out of the sandbox install: the check does not need AIR. It is left out only when the manifest pins a `maka-raka/air` release tarball whose tag and file version match, and the lockfile resolves that exact URL with `sha512` integrity. Every other dependency must still come from the registry (#269).

## 0.5.0-rc.7 (2026-12-30)

Release candidate with the fixes from the rc.6 pilot, in which an approved build was published and its pull request opened and merged (#195). It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. Exact-commit approval in the managed runtime is still a manual operator step (#251).

### Fixed

- **The lite watchdog waits for GitHub to link a merge to its PR.** GitHub associates a merge commit with its pull request a few seconds after the merge. A poll in that window used to latch the checkpoint permanently on an approved merge. A new head without any associated PR now counts as pending: trusted operations are denied, but nothing latches. It latches only when the evidence is still missing five minutes after the first pending observation since the last verified revision, or at once when the merge is associated but not approved. A direct push to main without a PR is therefore latched up to five minutes later than before; operations stay denied in the meantime (#264).
- **The lite gate no longer reads check runs.** Fine-grained tokens cannot read them in a private repository, so the build and review gates always failed in the managed pilot. In lite mode the gate now checks commit statuses only, with the operator's signed `air/check` required. Standard mode is unchanged (#255).

## 0.5.0-rc.6 (2026-12-30)

Release candidate that lets the containerized managed pilot publish an approved build and open its pull request (#195, #261, [ADR-0018](docs/architecture/adr/0018-containerized-trusted-runtime.md)). It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. Exact-commit approval in the managed runtime is still a manual operator step (#251), and review cannot read check runs with fine-grained tokens in a private repository (#255).

### Added

- **`air pr <issue>`: AIR opens the issue's pull request.** After `air/issue-<n>` is published, the agent asks the trusted command broker to open the PR into the default branch. The broker uses the agent token it already holds, so no new App or key is needed, and the agent still never sees a token. The PR has a fixed title and an `AIR-Issue: #<n>` line. An open PR for the branch is a no-op, and anything ambiguous needs operator reconciliation. It never updates, approves or merges. The skill template's build phase now uses it instead of `gh pr create`.

### Fixed

- **The contained push broker can publish.** The runtime image now includes git. Before, the broker refused every agent push, even with a valid exact-commit approval, because it verifies, imports and publishes bundles with git.

### Changed

- The trusted PR provisioner writes `AIR-Issue: #<n>` in the PR description instead of `Refs #<n>`.

## 0.5.0-rc.5 (2026-12-29)

Release candidate with the fixes from the first live run of the containerized managed runtime on Docker Desktop (#195, [ADR-0018](docs/architecture/adr/0018-containerized-trusted-runtime.md)). It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. The managed pilot still stops after build: it cannot yet approve the agent's exact commit or open the pull request (#251).

### Fixed

- **Ctrl+C stops the pilot cleanly.** The supervisor's Docker commands, including the `docker wait` that confirms each role's exit, now run in their own process group. Before, Ctrl+C in the terminal killed them too, so the stop could never be confirmed: the pilot reported `Intake stop unconfirmed; brokers retained` and kept the brokers and the ownership lock.
- **Agents can install a release-pinned AIR.** The agent egress profile now allows `release-assets.githubusercontent.com`, where GitHub serves release downloads. Before, `npm ci` failed with 403 in every broker-only agent of a project that pins AIR as a release tarball. Operators start the egress proxies themselves, so restart them from this release's runtime image.

### Documentation

- The operator token also needs Contents: read. Fine-grained tokens have no Checks permission and cannot read check runs in a private repository.
- Run the managed commands with the reviewed CLI under a clean PATH, not `npx`.
- Provision `air/issue-<n>` before `/air initialize`. Remove retained agent containers before the next start. A checklist for reconciling a retained ownership lock.

## 0.5.0-rc.4 (2026-12-29)

Release candidate that fixes restarting the containerized managed runtime ([ADR-0018](docs/architecture/adr/0018-containerized-trusted-runtime.md)). The first live run of `air up --pilot` on Docker Desktop with 0.5.0-rc.3 could start only once per project. It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. Live acceptance of the contained runtime is still open (#231, #195).

### Fixed

- **`air up --pilot` starts again on the project's kept volumes.** volume-init now takes each volume back before setting its mode, so a volume the runtime user already owns no longer fails with `Operation not permitted`. It still runs with only the `CHOWN` capability.
- **Every start creates fresh role containers.** Compose restarted the previous run's role container, whose secret files belonged to that run's removed staging directory, so the start failed. Roles and volume-init are now always recreated. Stopping still never kills or removes anything.

## 0.5.0-rc.3 (2026-12-29)

Release candidate for the containerized managed runtime ([ADR-0018](docs/architecture/adr/0018-containerized-trusted-runtime.md)), so that `air up --pilot` can run on Docker Desktop. It is published as a GitHub pre-release; a maintainer then publishes its Docker images with the manual **Docker distribution** workflow. Live acceptance of the contained runtime on Docker Desktop and Linux is still open (#231, #195).

### Changed

- **The runtime image includes the Docker client.** It now carries the Docker CLI 29.10.2 and the Compose plugin 5.8.1, static release binaries pinned by SHA-256 per architecture, without the daemon, containerd or runc. The contained queue of the upcoming managed runtime starts agents with them ([ADR-0018](docs/architecture/adr/0018-containerized-trusted-runtime.md)). The image grows by about 70 MB. No role gets access to a Docker socket from this change.
- **`air up --pilot` runs the five roles as containers.** After admission it starts one Compose project per repository from the verified runtime image ([ADR-0018](docs/architecture/adr/0018-containerized-trusted-runtime.md)). The roles share sockets and state on that project's named volumes instead of host directories, so the pilot works on Docker Desktop. Each role reads its own credentials as Compose secrets. These are staged in a fresh directory under the private `~/.air-managed-runtime` root and removed once the queue is ready, or when the pilot stops. Agents mount only the push socket and their own issue's command socket, as volume subpaths. Only the queue gets the Docker socket. Stopping still never kills or removes anything; the volumes outlive the pilot.
- **Role files hold no host paths.** Contained roles get every socket, state, audit and integrity path from the project's volumes. `air setup --roles` now writes only the five role files, without state directories. A role file that still sets one of the old path variables (`AIR_STATE_DIR`, `AIR_LAUNCH_DIR`, `AIR_AUDIT_LOG`, `AIR_LITE_INTEGRITY_FILE`, the push and command socket or directory variables) is refused with a message naming the role; remove those lines. `AIR_BROKER_DOCKER_SOCKET` stays: it is the host's Docker client socket.
- **The fork-based runtime is removed.** The roles no longer accept `--supervised`, and the host process factory and its IPC readiness are gone. Running a role standalone, and the manual broker-only queue with `--managed`, are unchanged.
- **`air up --check` and `air doctor --runtime` check the contained topology.** The `trusted-state-paths` check is replaced by `staged-secrets`. It fails when `~/.air-managed-runtime` is not private or still holds an `air-secrets-*` directory from a run that did not stop cleanly. The images check, now `images-egress-and-engine`, also confirms that the engine socket is reachable from the verified runtime image, as the queue will use it. `air up --check` now requires the same trusted host as the pilot.

## 0.5.0-rc.2 (2026-12-24)

Release candidate for the project-local managed Docker runtime ([Running AIR in Docker](docs/engineering/docker.md)). It is published as a GitHub pre-release. After the release, a maintainer can publish its Docker images with the manual **Docker distribution** workflow; the managed commands below need the `air-images.json` that workflow attaches. Actual macOS Docker Desktop host acceptance is still open (#195).

### Added

- **Verified Docker images for a release.** The manual Docker distribution workflow publishes digest-pinned AIR runtime and agent images for `linux/amd64` and `linux/arm64` to GHCR, attests both indexes and attaches an attested `air-images.json` to the release. Both architectures are built and smoke-tested natively in CI before a commit counts as tested. `air docker verify <manifest> <commit>` checks the manifest and both image attestations against the installed version and an approved commit.
- **A project-local runtime lock.** `air setup <manifest> <commit>` verifies the release and writes the non-secret `.air/runtime.json` in the target checkout: the release commit, image digests, origin hint and a Compose project name unique to the checkout. `air docker plan` prints the broker-only Compose plan it implies, for review only.
- **Private role configuration.** `air setup --roles <dir>` creates the five role files (`poller`, `push`, `command`, `queue`, `ui`) and their private state directories outside the checkout. Credentials and IDs are left for the operator to fill in.
- **Guided onboarding.** `air onboard --prepare` runs the release check, the lock and the role scaffold in one step; `air onboard --check` runs the read-only startup preflight afterwards.
- **Managed runtime diagnostics.** `air doctor --runtime <manifest> <commit> <roles>` reports pass, fail or skipped for the host, release and lock, role files, trusted paths, images and egress, and scoped container inventory, each with a fix. `air up --check` runs the same preflight before startup. The existing `air doctor --strict` is unchanged.
- **A managed private pilot.** `air up --pilot <manifest> <commit> <roles> --host-accepted` verifies each role's credentials and the private repository, takes an exclusive per-repository lock, and starts the push broker, command broker, console, poller and queue in order, each after the previous one reports ready. Agents run in isolated broker-only Docker containers. Ctrl+C stops intake first and waits for every agent container to exit; nothing is killed or removed, and ambiguous state keeps the lock for the operator. Bare `air up` is refused.
- **Control from another terminal.** `air status`, `air logs` and `air down <repository-id>` talk to the running pilot over a private Unix socket in its ownership directory.
- **Docker host egress acceptance.** A credential-free script checks both isolated egress profiles and cross-profile denial on the selected Docker host and records its platform and versions. Passing it alone does not make a host accepted.

### Fixed

- **The console no longer shows a stale or unreadable agent inventory as current.** A missing, malformed, future-dated or older-than-60-seconds snapshot is shown as unknown, without live badges or attach commands, and raw error text is replaced by fixed messages.
- **Broker socket isolation is checked by behaviour across Compose versions**, not by one Compose version's JSON output.

## 0.5.0-rc.1 (2026-11-22)

Release candidate for 0.5.0, for the [first live run](docs/engineering/first-run.md). It is published as a GitHub pre-release, so the latest release stays 0.4.0.

### Security

- **The agent can no longer turn its own pull request green.** The review gate counted every commit status on the head commit, whoever set it, and a token that can push can also set statuses (a classic `repo` token does). Now AIR reads each status with its creator and ignores the ones set by the agent account (matched by immutable ID). For each context, the newest remaining status counts. A status whose creator can't be read never counts as passing. Nothing changes for checks that CI reports.
- **The agent can no longer hide a failing check behind its own statuses.** The review gate read only the first 100 commit statuses and check runs of the head commit. Statuses are listed newest first, so the agent could set 100 statuses of its own: they were ignored, but they pushed a failing CI status off the page, and one passing check run was enough to open the gate. Now AIR reads every page, up to 1,000 statuses and 1,000 check runs. If there are more, the checks don't count as green.
- **In lite mode, only the operator's `air/check` opens the review gate.** Before, any status not set by the agent counted, including one set with the repository owner's credentials, which Claude Code may use in lite. Now, with `AIR_MODE=lite`, the gate requires `air/check` from the operator account (matched by immutable ID) and ignores that context from anyone else. Set `AIR_MODE=lite` in every AIR process, the agent's included.
- **`air-check` no longer runs hooks from the project checkout.** `git worktree add` ran the checkout's `post-checkout` hook (including a husky-style `core.hooksPath`) with the operator's token in its environment, and the agent can write to that checkout. Git now runs with hooks and fsmonitor turned off and without AIR's tokens in its environment.

- **A delivery can no longer change the rules it is judged by.** The gate in build and review now refuses a pull request that adds, changes, removes or renames a protected path, by default `.github/**` and `.claude/**` (CI, the review lenses, the delivery skill, Claude Code settings). It also refuses one that targets another branch than the default one, or that has more files than GitHub lists. The list lives in `.github/air-policy.json`, read from the default branch, never from the pull request; the file itself is always protected ([ADR-0017](docs/architecture/adr/0017-protected-paths.md)). **Upgrading:** without the file, the defaults apply. A delivery that has to change one of these paths now needs an approver's `/air allow-protected <commit>`, or a narrower list in the policy file.

- **A review can no longer skip a lens it needs.** The review gate now requires the lenses the policy names for the pull request: always `code`, `tests` and `scope`; `deps` for `package.json` or `package-lock.json`; `data` for `migrations/`; `security` for a high-risk issue. The agent chose lenses from `lenses.md` before, and nothing checked them. Set your own rules in the `lenses` section of `.github/air-policy.json` ([ADR-0017](docs/architecture/adr/0017-protected-paths.md)). **Upgrading:** if you removed one of those standard lenses from `.claude/agents/`, remove it from the policy too, or reviews can't pass. `air templates` updates an untouched skill and `lenses.md`, which tell the agent to run `air lenses`.

### Added

- **Review lenses now have to pass, not just run.** Each lens ends with `Verdict: PASS` or `Verdict: CHANGES`. The review report records `lensVerdicts`, and the gate passes only when every lens that ran says `pass`. While rounds are left, the gate sends the agent back to fix and review again. After `reviewRounds` rounds (policy file, default 2), the agent blocks and a person decides. A round is a review report in the current run. The console shows each lens's verdict ([ADR-0013](docs/architecture/adr/0013-agent-roles.md) §6). **Upgrading:** run `air templates` to update untouched lens files and the skill. A review report without verdicts no longer passes the gate.
- **A watchdog for agent runs** ([ADR-0011](docs/architecture/adr/0011-agent-execution.md) §7):
  - **Time limit.** A headless session is stopped after `AIR_AGENT_MAX_RUNTIME` (default `2h`), and the run is closed as usual.
  - **Finisher for dead containers.** If an agent container exits with an error before closing its run (out of memory, a host restart), the launcher starts one finisher, `air-agent --finish <issue>`. It runs `air-finish-run` from the default branch with the agent's credentials, without Claude Code, so the issue doesn't stay working with nobody on it.
  - **Launcher interface.** The launcher's round is now `roundOnce()`, which returns both the dispatched and the recovered runs.
- **Headless agent runs.** In `AIR_AGENT_MODE=headless`, the Docker agent runs `claude -p` with no permission prompts and at most `AIR_AGENT_MAX_TURNS` turns (default 200). It runs what the new managed allow list covers and refuses the rest; deny rules still win. After the session, `air-finish-run` runs `air gate` if the gate would pass, or `air block` with the gate's problems, so a launched run never leaves an issue working with nobody on it. The transcript goes to the agent audit volume ([ADR-0011](docs/architecture/adr/0011-agent-execution.md) §6). Rebuild the agent image; interactive runs are unchanged apart from fewer prompts for the allowed commands.
- **`air doctor` checks that the setup can run**, besides the hardening checklist:
  - each token it finds belongs to its account, asked with that token;
  - each signing key matches its public key;
  - the policy file on the default branch is valid;
  - every lens the policy can require is installed;
  - `AIR_AGENT_MODE` is valid, with a warning if launched runs aren't headless.

  It also reads `.env.air.poller`, `.env.air.agent` and `.env.air.deploy` when present, so one run covers the Docker layout.
- **`air gate <issue> --check`** prints what the gate would say now, without moving state. It exits 2 only if the phase is working and the gate would refuse it.
- **Docker agent: a Stop hook that asks the gate.** Before Claude Code ends a session, `air-stop-hook` runs `air gate --check`. If the gate would refuse the working phase, the agent gets the problems and carries on, at most `AIR_STOP_HOOK_MAX` times per run (default 3). Rebuild the agent image ([ADR-0011](docs/architecture/adr/0011-agent-execution.md) §5).
- **Report highlights.** Every phase report now starts with `## Summary` and one to five one-line bullets. `air report` records them as the signed fact `highlights` and refuses a report without them, and the console shows them on the issue page ([ADR-0013](docs/architecture/adr/0013-agent-roles.md) §5). **Upgrading:** an open delivery whose current report has no highlights needs a new report before its gate passes. `air templates` updates an untouched skill.
- **`/air allow-protected <commit>`** lets an approver who reviewed a delivery's pull request at that commit let it change protected files ([ADR-0017](docs/architecture/adr/0017-protected-paths.md)). The operator records the decision, signed and bound to the pull request and the full head commit; a new push needs a new approval. The gate's message names the command with the current commit. The operator token needs no new permission.
- **`air lenses <issue>`** prints the review lenses the gate will require for the delivery's pull request, and anything else that would keep it closed.
- **`air init` writes `.github/air-policy.json`** with the default protected paths and lens rules. `air templates` never changes it. Demo mode writes none and uses the defaults.
- **Lite mode for repositories without branch rules** ([ADR-0016](docs/architecture/adr/0016-lite-mode.md)), step 1. `AIR_MODE=lite` tells `air doctor` not to require default-branch rules, which a private repository on GitHub Free can't have. Instead, it warns that the branch is unprotected. In the default `standard` mode, missing or unreadable branch rules now come with a hint to use lite. `air doctor` has a new `warn` status that never fails the audit, even with `--strict`.
- **`air-check <issue>` for lite mode** ([ADR-0016](docs/architecture/adr/0016-lite-mode.md)), step 2. Where no CI runs, the operator runs `AIR_CHECK_COMMAND` on a clean worktree of the delivery's pull request head, without AIR's tokens in its environment, and sets the `air/check` commit status that the review gate counts. The operator's token needs Commit statuses: read and write. `air templates` updates an untouched `air-delivery` skill, which now forbids the agent to run it.

## 0.4.0 (2026-11-20)

### Security

- **A state is trusted only with a history AIR could have written** ([ADR-0010](docs/architecture/adr/0010-zero-trust.md) step 7). Before, it was enough that the label and the latest signed anchor agreed, so a compromised agent could set and sign a later phase itself. Now, from the operator's first anchor on, each anchor must follow from the previous one by a move its author's role may make; otherwise the state is `untrusted-state` with `state-history-invalid`. Nothing changes for deliveries AIR moved normally. **Upgrading:** an open delivery that has no anchor from the operator yet (it was anchored only by the agent, in bootstrap mode) is untrusted in `require` mode: keep `AIR_STATE_ANCHORS=bootstrap` until an approver has moved it once.
- **The deploy workflow no longer runs dependency install scripts.** The job that holds `AIR_DEPLOY_TOKEN` and `AIR_DEPLOY_SIGNING_KEY` now runs `npm ci --ignore-scripts` and restores no npm cache, so a dependency of your project cannot replace `air-deploy` before it runs. `air templates` updates an untouched `.github/workflows/air-deploy.yml`; if you changed the file, make the same two edits yourself.
- **Docker agent: an existing agent branch is checked before it is used.** The agent container continues `air/issue-<n>` only if the branch's own changes leave `.claude/`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.github/` and the AIR entry in `package-lock.json` untouched; otherwise it stops and lists the files. Claude Code in the container now ignores project hooks, MCP servers and permission rules. Rebuild the agent image. If a project relies on its own Claude Code hooks, MCP servers or allow rules inside the AIR agent container, they no longer apply there.
- Repository hardening recommends a ruleset for `air/**` and Code Owners for Claude Code configuration and instruction files.
- AIR's release is built and tested in a job without write or signing permissions; a separate job checks the tarball's hash, attests it and publishes it.
- Docker: Claude Code is pinned (2.1.318) instead of `latest`, and containers have process, memory and CPU limits.
- The documentation now says plainly that Claude Code deny rules are not a security boundary.

## 0.3.0 (2026-11-20)

### Breaking

- **Node.js 24 is required** (was 22). AIR's bins, Docker images and CI now run on Node 24.
- **The deploy workflow moves to Node 24.** `air templates` updates an untouched `.github/workflows/air-deploy.yml` to `node-version: "24"`. Run `npx --no air templates --check` first and make sure the project's CI can use Node 24; if you changed the file, edit `node-version` yourself.

### Added

- **Demo mode** for a first try on a throwaway repository: `npx --no air init --demo <owner>/<repo>` installs the skill and four review lenses and writes a private `.env.air` with generated keys. Demo mode skips the repository hardening and is not production-safe: it is bound to the repository in `AIR_DEMO`, every process warns, and `air doctor` fails while it is on ([ADR-0014](docs/architecture/adr/0014-demo-mode.md)). Projects that do not set `AIR_DEMO` are unaffected.
- **Delivery flow metrics in `air-ui`** ([ADR-0015](docs/architecture/adr/0015-delivery-flow-metrics.md)). The board shows where delivery time goes: the share spent waiting on people versus agent work and launch queue, the current human-wait queue (longest first, with what each issue needs), median and p90 time per phase, lead time and closes in the last 7 and 28 days. Each issue page shows its own timeline. Everything is derived from signed state anchors and the poller's verified audit log; nothing new is stored.

- **Docker** ([ADR-0011](docs/architecture/adr/0011-agent-execution.md), [docs](docs/engineering/docker.md)). A poller image (`Dockerfile`) and an agent image (`docker/agent/`) with Claude Code in tmux, one container per issue run, and `compose.yaml` with split env files: `.env.air` (public), `.env.air.poller`, `.env.air.agent`, so each signing key reaches only its own process. The agent container refuses a token that is not the agent's, installs dependencies without their scripts, and runs with Claude Code deny rules it cannot change.
- **Automatic agent runs** ([ADR-0011](docs/architecture/adr/0011-agent-execution.md) §3–4). With `AIR_AGENT_LAUNCH_PHASES` set, the poller queues an agent run when an approver's command makes one of those phases ready; a new `air-launcher` bin starts it with `docker compose run`, at most `AIR_AGENT_MAX` at once and one per issue. Only transitions AIR applied count: a label set by hand never launches anything. The launcher refuses to start with any AIR token or signing key; the poller never gets the Docker socket. Off by default.
- **Read-only console `air-ui`** ([ADR-0012](docs/architecture/adr/0012-read-only-console.md)) on `localhost:7420`: the delivery board, _Needs you_ with the exact `/air` command to post, an issue page (state and why it is trusted or not, phase progress, signed reports, timeline), agent runs, the launch queue and the audit log. It holds one read-only token, refuses a service account's token and any AIR key, never posts, serves no scripts and binds to `127.0.0.1`. `docker compose --profile ui up -d ui`.
- **Intake verdict, risk and model routing** ([ADR-0013](docs/architecture/adr/0013-agent-roles.md)). A requirements report may carry `recommendation: "reject"` (no task size needed; the console offers `/air close` or `/air rework`) and `risk: "low" | "high"`. `AIR_AGENT_MODELS` picks the model per phase, with `high-risk` winning for high-risk issues; the launcher passes it as `ANTHROPIC_MODEL`.
- **Review lenses** ([ADR-0013](docs/architecture/adr/0013-agent-roles.md) §3). Nineteen read-only Claude Code subagents (`.claude/agents/air-review-*.md`, tools `Read, Grep, Glob`). `air init` installs eleven standard ones; `--lens <names|all>` adds `resilience`, `concurrency`, `privacy`, `infra`, `rollout`, `cost`, `ai-safety`, `observability`. `.claude/skills/air-delivery/lenses.md` decides which run; the review agent runs them in parallel within its one run and reports `lenses`. Lens names are any `[a-z][a-z0-9-]{0,31}`, so projects can add their own.
- **`air templates`** ([ADR-0013](docs/architecture/adr/0013-agent-roles.md) §4). Every file `air init` writes ends with an `air-template` marker. `air templates` replaces untouched copies, keeps the ones you changed (`--force` replaces them) and adds missing standard files; `--check` writes nothing and exits 2 when the project is behind.

### Upgrading from 0.2.0

- Files installed by 0.2.0 have no marker, so `air templates` reports them as `modified` and keeps them. To take the new skill (intake risk and reject, review lenses), compare `.claude/skills/air-delivery/SKILL.md` with the template and update it, or delete it and run `npx --no air templates`.
- Nothing else changes until you opt in: automatic launch needs `AIR_AGENT_LAUNCH_PHASES`, model routing needs `AIR_AGENT_MODELS`, the console and Docker are separate processes.

### Changed

- Templates are grouped by provider in the package: `templates/claude/` (review lenses, `air-delivery` skill) and `templates/github/` (deploy workflow). Where they are installed in your project is unchanged, and untouched files update normally.
- Docker base images are pinned by digest.
