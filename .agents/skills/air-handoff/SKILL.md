---
name: air-handoff
description: Resume AIR development, prepare a milestone handoff, or choose the next safe task after a PR merge. Use for onboarding, roadmap/status checks, and release or pilot readiness planning.
---

# AIR handoff workflow

1. Read the repository-root AGENTS.md, HANDOFF.md and ROADMAP.md. Resolve
   relative paths from the repository root. Treat the handoff as a dated snapshot.
2. Inspect the current branch, working tree, package version, applicable ADRs,
   open issues and PRs, and CI for the exact target SHA. Do not discard local
   changes. If GitHub access is absent, state which facts cannot be refreshed.
3. Identify the highest-priority unmet acceptance criterion. Check the public
   release checklist and security-hardening-sprint runbook for release/pilot
   tasks. Report verified, pending and unknown items separately.
4. Propose one bounded change with affected components, ports, invariants and
   tests. Obtain approval before release/tag, credential, external writes,
   issue closure, deployment or production access. Do not weaken security or
   architecture gates. No production credentials during the pilot.
5. For an approved code task, follow the architecture playbook, run the
   quality suite in a trusted development environment, and verify CI for the
   new PR head. For a documentation-only task, verify paths and consistency.
6. Update HANDOFF.md on durable milestone changes with the observed SHA,
   evidence links, remaining acceptance and next step. Public content must be
   sanitized. Report blockers, commands actually run and checks not run.

Keep AIR's development assistant separate from its runtime agent and trusted
operator. Do not treat agent reports as independent attestation. Stop on
unverified security prerequisites rather than falling back to demo or legacy
credentials.
