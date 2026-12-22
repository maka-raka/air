# AIR goals

AI Relay (AIR) is an AI-assisted software delivery orchestrator, not an autonomous
authority. The human owns approvals, merge, deployment and mitigation; agents
execute bounded work and submit evidence. See [README](README.md) and
[arc42](docs/architecture/arc42.md) for the product and architecture.

## Outcome and scope

- Deliver a deterministic, auditable issue-to-delivery workflow: requirements,
  design, build, review, accept and observe.
- Keep the delivery domain platform-neutral; GitHub is the first adapter.
- Bind trusted decisions to actual repository, issue, revision and evidence.
  Agent claims alone are not independent verification.
- Enforce architecture and code quality mechanically where possible; use
  explicit review for semantic quality and security boundaries.
- Prove the MVP on one disposable private repository before expanding access,
  supporting additional integrations or enabling production operations.

## Non-goals for the current milestone

- No production credentials, customer data, production releases or automated
  mitigation during the pilot.
- No new platform/provider integration, autonomous multi-agent execution or
  redesign before the first safe live run.
- No weakening CI, sandboxing or review gates to make a task pass.
- Codex is a development tool for this repository; transferring development to
  Codex does not replace AIR's existing runtime agent or add a Codex adapter.

Success is observed pilot evidence, not a green unit-test suite alone. The
[roadmap](ROADMAP.md) defines the sequence; [handoff](HANDOFF.md) records the
last observed checkpoint. Architectural proposals stay in issues/ADRs until
approved.
