---
name: rookery
description: "Use the rookery handoff ledger (a separate tool) for cards with proof, an inbox of what waits on the user, and claimable tasks. Use for 'write a handoff card', 'what is waiting on me', 'inbox', 'claim a task', 'catch me up on this repo', 'what was I doing here' and 'rookery'. Not a handoff document; for that, use handoff."
allowed-tools:
  - Bash
---

# rookery

rookery is a separate tool: https://github.com/borkweb/rookery. Bork needs integration 1.x (1.0.0 or later).

- **Check**: `command -v rookery`, then `rookery version --json`; `integration` must start with `1.`.
- **Install**: clone the repo, then `npm link` in it, or put a symlink to `client/rookery.mjs` named `rookery` on PATH. For the MCP tools, install the rookery plugin (`/plugin marketplace add borkweb/rookery`, `/plugin install rookery@rookery`). Bork registers no MCP server.

Commands agents use:

- `rookery brief`: at the start of a session in a repo.
- `rookery inbox`: what waits on the user, each item with the command that answers it.
- `rookery card --status <s> --asked <t> --did <t>`: at the end of a task, when blocked, or when a decision waits.
- `rookery tasks`: list, claim and finish tasks.

How bork uses it:

- desk's `runs.mjs` mirrors every run as a source card (`source: bork-desk`, channel `runs/<run>`) that shows its current state, `in-progress` included, plus one card per question. Answer a run's question with `runs.mjs answer <run> Q<n> --answer <t> --by user`, never `rookery resolve`. `runs.mjs mirror --all` backfills older runs.
- Each Claude Code and Codex session keeps one card (`source: bork-session`, channel `sessions/<repo>`) with its branch, model and turn count, from the plugin's `Stop` and `SessionEnd` hooks. Cards join on the labels `run`, `session`, `harness` and `model`.
- Offload builders get `ROOKERY_READONLY=1`: they read, never write.
- A watcher cannot start a desk run directly: `runs.mjs start` needs herdr, and an exec watcher's child gets only `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL` and the rookery variables. Use a herdr watcher that prompts a coordinating session's pane, and let that session start the run.
- Sessions outside offload can claim rookery tasks. Offload builders cannot: a claim is a write.

Everything else: the [README](https://github.com/borkweb/rookery#readme) and [docs/integrations.md](https://github.com/borkweb/rookery/blob/main/docs/integrations.md).
