# Local Codex setup for AIR

Open this repository in the Codex desktop application (local project/worktree)
or launch Codex CLI from the repository root. Codex reads root AGENTS.md and
can use the repository's air-handoff skill under .agents/skills. See
[Codex CLI](https://developers.openai.com/codex/cli/) and
[AGENTS.md guidance](https://developers.openai.com/codex/guides/agents-md/).

Start with HANDOFF.md; keep GitHub and the existing architecture documents as
the shared source of truth. Do not copy a cloud session's authentication state,
global configuration, secret files or raw chat history into the repository.

No active project configuration is necessary for onboarding. The example
config file is deliberately not auto-loaded. Review it and your local
organization/user policy before creating config.toml; do not relax sandbox
or approval controls. Never enable full access just to get CI passing. Keep
personal MCP credentials/configuration and environment secrets in approved
local storage. Codex is for developing AIR, not a substitute for AIR's broker
or operator sandbox.
