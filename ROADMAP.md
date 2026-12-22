# AIR roadmap

This is a prioritization proposal for the next development milestone, not a
claim that the security issues are resolved or their acceptance criteria met.
GitHub issues are the task backlog; refresh their state before selecting work.

## P0: establish a safe test baseline

1. Review the current main SHA and successful CI. Verify main protection and
   release-tag rules; obtain remaining owner sign-offs in the
   [public release checklist](docs/public-release-checklist.md) (#7, #113).
2. Publish and verify the attested release candidate only after the authorized
   maintainer approves release. The intended version is determined by
   package.json; never force-update a published tag.
3. Prepare a disposable private Node repository with synthetic data, scoped
   test-only GitHub App identities, and a trusted Linux Docker Engine 28+
   operator environment (#91, #92).
4. Follow the current [operator acceptance runbook](docs/engineering/security-hardening-sprint.md).
   Validate host isolation, egress, signed evidence, denied operations and
   recovery before using any real project.

## P1: first end-to-end pilot

- Prove the happy path: synthetic issue, approved transitions, agent branch PR,
  failing then passing trusted check, head-bound review, human-approved merge.
- Prove negative paths: unauthorized main change latches the watchdog;
  stale/modified evidence cannot authorize actions; forbidden network access
  and credentials remain inaccessible; restart and revocation are safe.
- Keep audit checkpoints and keys independently protected. Capture sanitized
  test results in the corresponding issues; never publish raw logs or secrets.
- Evaluate #110 (sandbox), #112 (egress), #113 (release and audit), #91 and #92
  against their actual acceptance criteria before recommending closure.
  No production cutover without a separate approval and resolved blockers.

## P2: post-pilot hardening and improvement

- Fix defects discovered by the pilot in small, independently reviewable PRs.
- Evaluate #24 (architecture enforcement) against existing automated rules and
  remaining review-only requirements.
- Reconcile the [open architecture questions](docs/architecture/open-questions.md)
  against current implementation and approved ADRs.
- Evaluate ideas from #98 and #148 only after the baseline is proven. Treat them
  as research, not commitments to implement.

Future phases require explicit scope and human approval. Keep PRs focused,
verify CI on their exact head, and update HANDOFF.md when a durable milestone
changes. Do not close issues solely because code has merged.
