# AIR Agent Engineering Contract

Follow `docs/engineering/architecture/playbook.md` and
`architecture/model.json` before editing production code.

For nontrivial changes, describe the domain responsibility, application
use case, required ports, adapters, and permitted dependencies before coding.

Do not weaken policy files or suppress checks to make a PR pass.
Run `npm run architecture:check`, `npm run policy:check`,
`npm run typecheck`, and `npm test`. Fix violations at their source.

The architecture model is an explicit contract, not an excuse to approve
arbitrary dependencies. Changes to it require architectural review.

Use OOP-first architecture with FP-style methods as defined in CONTRIBUTING.md.

## Resume and handoff

For a new session, read GOALS.md, HANDOFF.md and ROADMAP.md. Refresh the
current Git/GitHub state rather than assuming the handoff is current. Use
the repository's air-handoff skill for onboarding or milestone planning.
Keep approved architecture decisions in ADRs; keep issue status in GitHub.

Use Node 24+ and the package's existing scripts. The full verification
command is `npm run quality:check`. Follow the existing lint rules:
named constants and object-derived vocabulary types, no nested ternaries or
nested if statements, focused guard clauses, named HTTP statuses, and
Arrange / Act / Assert tests. Do not claim review-only conventions are
automatically enforced.

## Security and delivery boundaries

Read docs/engineering/security-hardening-sprint.md before any release or
live pilot. Use a disposable private test target, synthetic data and scoped
test-only credentials. Do not run legacy/demo paths as a substitute for
broker-only lite mode. Never expose privileged keys, raw logs, private
identifiers or chat transcripts in this public repo. Do not create tags,
merge, deploy, close issues or change security settings without the
appropriate human approval. Report CI and acceptance separately.
