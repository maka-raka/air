# ADR-0018 — Containerized Trusted Runtime

- **Status:** Proposed for review
- **Date:** 2026-12-25
- **Scope:** Where the five trusted roles of the managed runtime (`air up --pilot`) execute, how they and the agents share Unix sockets and state, and what stays on the operator host
- **Builds on:** [ADR-0007](0007-threat-model-and-trust-boundaries.md) (threat model), [ADR-0010](0010-zero-trust.md) (zero trust), [ADR-0011](0011-agent-execution.md) (agent execution), [ADR-0016](0016-lite-mode.md) (lite mode, broker transport)
- **Tracking:** [#231](https://github.com/maka-raka/air/issues/231), [#195](https://github.com/maka-raka/air/issues/195) (Docker Desktop host acceptance), [#203](https://github.com/maka-raka/air/issues/203) (project-local lifecycle)

## Context

The agreed direction for #195 and #203 is Docker-first. The normal developer workflow is project-local. It must work with ordinary Docker, including Docker Desktop on macOS, under the same security contract as a Linux Docker Engine. No separate Linux VM is required by default.

Today the managed runtime forks five host Node processes: push broker, command broker, console, poller and queue (`runtime-service-factory.ts`, `runtime-service-process.ts`). Only agents run in containers. The brokers create Unix sockets in operator-owned `0700` directories on the host, with mode `0600`. The queue bind-mounts the push socket and the issue's command socket, as single read-only files, into each agent container (`broker-compose-plan.ts`). The host checks each socket's owner, mode and canonical path. The agent's entrypoint checks the broker identity over the socket.

That holds on Linux, where the host and the containers share one kernel. It does not hold on Docker Desktop, where containers run in a VM. The first acceptance run on Docker Desktop (macOS 26, Apple silicon, Engine 29.10.2, Compose 5.8.1, AIR v0.5.0-rc.2 runtime image) observed:

| Host socket mounted as                             | Seen in the container                                      | Agent (`node`, non-root) |
| -------------------------------------------------- | ---------------------------------------------------------- | ------------------------ |
| its parent directory                               | `lstat` fails with `ENOTSUP`                               | cannot connect           |
| the socket file (as AIR does)                      | `root:root`, mode `0660`, whatever the host owner and mode | `EACCES`                 |
| the socket file, container user root               | same                                                       | connects                 |
| the socket file, `node` with supplementary group 0 | same                                                       | connects                 |

So on Docker Desktop the host's `0600` and owner checks describe a different object from the one the agent reaches. The only ways to connect are to make the untrusted agent root or a member of group 0. The same credential-free run passed the egress probes (`docker/egress/host-acceptance.sh`), so network isolation is not the obstacle. The socket boundary is.

Patching the agent for Docker Desktop would leave two security models, one per host type. Acceptance on one would say little about the other, and every socket check would depend on the platform.

## Decision

1. **All five trusted roles run as containers** from the verified, digest-pinned AIR runtime image (`air-images.json`, ADR-0016 release verification). Each repository gets one Compose project, with the name `.air/runtime.json` already derives. The roles keep their current entrypoints, configuration schema (`RuntimeRoleEnvironments`) and startup order: push, command, console, poller, queue.

2. **The operator host keeps only the control plane.** That is the installed `air` CLI:
   - release and lock verification;
   - live admission with each role's credentials (`RuntimeAdmissionPort`);
   - the per-repository ownership lock (`RuntimeOwnershipPort`);
   - the supervisor (`SuperviseRuntime`, `RunManagedRuntime`);
   - the private `status`, `logs` and `down` control socket.

   None of the host sockets is mounted into a container. The private role files stay outside the checkout.

3. **Sockets and state live on named Docker volumes, never bind mounts.** Each Compose project has separate volumes: push socket, command socket root, command control, poller state and launch queue, integrity checkpoint, and audit. The sockets are ordinary Linux sockets inside the Docker engine. Every role and agent runs as the same non-root user from the AIR images, so the existing checks hold unchanged inside the containers: owner equals self, mode `0600`, `0700` directories, canonical paths. This is the topology the broker CI smoke test already runs (`docker/broker/smoke.sh`). A fresh named volume is owned by root, so a one-shot trusted `volume-init` service (root, only `CHOWN`, no network) sets each volume to the runtime user and `0700` before any role starts.

4. **Mounts follow least privilege, as in ADR-0016.**
   - The push broker mounts its socket, ingress, quarantine and approval volumes. The agent never sees the last three.
   - The command broker mounts the command root and control volumes.
   - The queue mounts the control volume read-write and the socket volumes read-only, for its identity checks.
   - The console mounts the poller state, launch and audit volumes read-only.
   - Each agent gets only the push socket and its own issue's command socket, as read-only volume subpath mounts. It never gets a whole volume or a parent directory.

5. **Readiness comes from each role's own healthcheck, not fork IPC.** A role reports healthy after the same signal it sends today: socket or listener bound, or a successful queue or poll round. `RuntimeService.ready` resolves on a healthy state and rejects on an unhealthy state or a timeout. `stop()` sends the role's graceful stop signal and resolves only on a clean exit (code 0). It never kills. The supervisor's ordering, drain and retention rules do not change.

6. **Credentials reach each role as Compose secrets.** These are read-only files under `/run/secrets`. They are not in the container configuration, so `docker inspect` doesn't show them. Each role mounts only its own. The supervisor writes them from the already validated role snapshots into a private `0700` directory on the host and removes them after the services start.

   Outside Swarm, Compose ignores a secret's `mode` and `uid`. The secret is a plain bind mount that keeps the host owner. A `0600` file owned by the operator is unreadable to the runtime user on native Linux, while Docker Desktop happens to show it as the container user's. So the files are `0644`. The boundary is the private host directory plus the fact that only that role mounts the file, read-only. Inside the container the role's user is the only one running.

7. **Only the queue gets the Docker API.** As today, it starts the agents and reads the scoped inventory. Access to the Docker API is equivalent to root on the engine, so giving the queue the socket's group adds no privilege. No other role, and no agent, gets the Docker socket or a supplementary group.

8. **The console is published on `127.0.0.1` only.** The bind address stays `AIR_UI_HOST=127.0.0.1`, and the role-file check keeps refusing any other value.

9. **No fallback.** There is no fallback to host processes, bind-mounted sockets, relaxed modes, `--group-add 0` for agents, or the legacy launcher. A host whose engine cannot run this topology fails admission with a named reason.

## Architecture

- **Domain:** unchanged. The runtime has no domain policy.
- **Application:** `SuperviseRuntime`, `RunManagedRuntime` and their ports (`RuntimeLifecyclePort`, `RuntimeService`, `RuntimeOwnershipPort`, `RuntimeAdmissionPort`, `RuntimeInventoryPort`) are unchanged. `PlanRuntime` grows from an agent-only plan to the whole project plan.
- **Adapters (local):**
  - `ContainerRuntimeServices` implements `RuntimeLifecyclePort` with Compose services and healthchecks, replacing the fork-based `RuntimeServiceProcess`.
  - `RuntimeComposePlan` renders the project, extending `BrokerComposePlan`.
  - `RuntimeSecretStage` writes and removes the per-role secret files.
  - The existing inventory, ownership and control-channel adapters are reused.
- **Composition:** `runtime-up-cli.ts` wires the container adapters in place of the process factory.
- **Dependencies:** no new packages. Docker and Compose are driven through the existing CLI adapters. The architecture model needs no new layer or dependency rule. If an implementation slice needs one, it comes back here for review.

## Trust boundaries

- **Docker engine.** It is trusted, as before. Anyone with access to the Docker API on the host or in the VM is root there, as ADR-0007 already assumes for the launcher.
- **Operator host to roles.** The boundary is the Compose plan and the secret files. A role reads nothing from the host beyond its own secrets. The role files and the host control socket stay on the host.
- **Agent to brokers.** The agent sees two native sockets owned by the shared non-root user, mode `0600`, mounted read-only. The broker still verifies every request. The agent's identity probe still runs before Claude Code starts.
- **Agent to agent.** Each issue's command socket lives in its own subpath, and an agent mounts only its own. Agents keep sharing the push socket, as today. The push broker binds each request to the issue's branch.

## Consequences

- One topology on Linux, macOS Docker Desktop and CI. A Docker Desktop acceptance run then tests the same thing CI does.
- The operator host needs the AIR CLI, Docker and Compose only. It no longer needs a trusted PATH or Node for the roles themselves.
- Role output moves to container logs. `air logs` keeps showing the fixed lifecycle events only. Raw role logs remain the operator's to read.
- Every role restart is an explicit supervisor action, as before. Compose restart policies stay off.
- Each project's volumes outlive the services. Removing a project's volumes is a separate, explicit operator step, never part of `down`.
- The host-process mode of `air up --pilot` is removed once the container mode passes acceptance. It is not kept as a fallback.

## Verification and rollout

1. **Spike, credential-free.** On Docker Desktop and native Linux, run a push broker and a fixture command broker as containers on named volumes, and an agent container with volume subpath mounts. Show that:
   - the agent connects and the identity probe passes;
   - the in-container owner and `0600` checks pass;
   - a second agent can't reach another issue's socket;
   - Compose secrets are read-only files in that role only, absent from its configuration.

   **Done** in `docker/runtime/volume-sockets-smoke.sh` ([#233](https://github.com/maka-raka/air/pull/233)), which runs in both native Docker CI jobs. It passed on:
   - Docker Desktop on macOS (Apple silicon, Engine 29.10.2, Compose 5.8.1);
   - native Linux AMD64 (Engine 29.4.2, Compose 5.1.3);
   - native Linux ARM64 (Engine 28.0.4, Compose 2.38.2).

   In all three, the agent saw both sockets as `uid=1000 mode=600` on read-only subpath mounts, both identities matched, the other issue's socket was not mounted, a missing issue socket refused the agent, and the brokers exited 0 on stop. The spike found the secret ownership behaviour in §6. Volume subpaths need Engine 26 or later.

The five roles can't move in separate steps:

- the queue talks to the command broker over its lifecycle socket and checks both broker sockets with `lstat`;
- the poller writes the launch queue and integrity checkpoint the queue and brokers read.

Split across the macOS VM boundary, these fail the same way the agent's sockets did. So the slices build the container pieces first and switch all five roles at once:

2. **Worker container mode.** `RuntimeWorkerChannel` gets a contained mode: readiness writes a marker on the role's tmpfs for its healthcheck, and `SIGTERM` is the stop request. Roles read their credentials from the secrets directory, with no shell wrapper. Not wired yet.
3. **Project plan.** `RuntimeComposePlan` renders `volume-init`, the five roles and the agent service from the lock and the validated role snapshots:
   - volumes and per-role mounts (§3–4);
   - secrets (§6);
   - healthchecks (§5);
   - the console on `127.0.0.1`;
   - the Docker socket for the queue only.

   CI validates it with `docker compose config`. Not wired yet.

4. **Lifecycle adapters.** `ContainerRuntimeServices` (Compose start with health wait, stop requiring exit 0, never kill) and `RuntimeSecretStage`. Check how the queue reaches the engine's Docker socket as the runtime user on each host type, including the socket's group on Docker Desktop. A credential-free CI smoke test starts the whole project with fixture roles.
5. **Switch.** `air up --pilot`, `air up --check` and `air doctor --runtime` use the container topology. Role-file paths become volume names. The fork-based path and the host-side socket checks are removed. Docs are updated.

   **Done** in [#239](https://github.com/maka-raka/air/pull/239), [#240](https://github.com/maka-raka/air/pull/240), [#241](https://github.com/maka-raka/air/pull/241), [#242](https://github.com/maka-raka/air/pull/242) and the fork removal that follows them. Two implementation details came out of this step:
   - The host can't reach the command control socket on a volume. So the contained queue seals command provisioning itself on its clean stop. A failed seal fails that stop, and the brokers are retained as before.
   - Docker Desktop refuses to mount files beneath a host directory that was removed and recreated under the same name. Secrets are therefore staged under the persistent `~/.air-managed-runtime` root, not the per-run lock directory.

   `docker/runtime/contained-project-smoke.sh` runs the supervisor's side in both native Docker CI jobs: staging, the real roles plan, the real push broker, secret mounts, removal and a SIGTERM stop. The other roles need live credentials, so step 6 covers them.
6. **Acceptance:** repeat the whole operator runbook (`security-hardening-sprint.md`) on Docker Desktop and on Linux. Record the results in #195 and #112.

Each slice keeps `air up --check`, `air doctor --runtime` and the CI smoke tests in step with the new topology.

## Alternatives considered

- **`--group-add 0` for agents on Docker Desktop.** This is the smallest change. But it puts the untrusted agent in group 0 and keeps two security models. Rejected.
- **Run agents as root on Docker Desktop.** Rejected for the same reasons, and worse.
- **A relay container that bridges the host sockets into a volume.** The agent stays unprivileged, but the host sockets still show as `root:root 0660` in the VM, and the operator then has to maintain two hops and two sets of checks. Rejected in favour of moving the brokers.
- **Broker transport over TCP on the internal network.** This loses the per-issue file-scoped socket and puts the brokers on the agents' network. Rejected.
- **A separate Linux VM (Lima, Multipass or UTM).** This keeps the current design, but every macOS user would have to run a VM by default, against the agreed direction. Kept only as an explicit fallback for hosts that fail acceptance.
