---
name: rookery
description: "Write and read handoff cards in a local ledger: a card says what was asked, what was done, the proof and what waits on the user. Use for 'write a handoff card', 'what is waiting on me', 'inbox', 'claim a task', 'catch me up on this repo', 'what was I doing here' and 'rookery'. Also holds the inbox of questions from desk runs. Not a handoff document; for that, use handoff."
allowed-tools:
  - Bash
  - Read
---

# rookery

A local SQLite ledger with Vercel Board's data model: messages, threads, labels, tasks with claims, and events. Cards, an inbox and watchers sit on top. The data stays on this machine in `${AGENT_HANDOFFS_DIR:-~/.agent-handoffs}/rookery`. `references/board-mapping.md` lists each difference from Board and every error code.

Run it as `node <skill dir>/rookery.mjs <verb>`, or as `rookery` after `rookery link`. Run `link` again after a plugin update, because the plugin cache path has a version in it. A shell inside a Codex sandbox may not be able to write the store (`store_unwritable`), so Codex uses the MCP tools (`rookery_brief`, `rookery_inbox`, `rookery_resolve`, `rookery_card`, `rookery_post`, `rookery_read`, `rookery_tasks`, `rookery_events`). `--run` proof is not available there.

## Decisions an agent can get wrong

- **At the start of a session in a repo**, run `rookery brief` (or call `rookery_brief`). It shows open cards, claimed tasks, stuck tasks and what waits on the user, and prints the actor you act as.
- **When to write a card**: at the end of a task, when blocked, and when a decision waits on the user. One card for each event, not one for each step. A card needs `--asked`, `--did` and `--status`; a `blocked` or `needs-decision` card also needs `--question`. `rookery card --help` lists the rest.
- **Inside a `do` run** (`BORK_RUN_DIR` is set), do not write end-of-task or blocked cards. The bridge from `runs.mjs` writes them. A builder (`OFFLOAD_HANDOFF` set) cannot write at all: each write fails with `builder_refused`, and reads work.
- **Proof**: completing a task or a `done` card needs a `command`, `file` or `url` item. A note does not count. `--run '<command>'` runs the command, records its exit code and output, and marks it verified. Through MCP, `command` proof is unverified and `file` proof is verified. Only rookery sets `verified`.
- **Waiting for an answer**: `id=$(rookery card ... --question ...)`, then `rookery wait "$id" --timeout 2h` as a background task. Never poll in a loop. Re-arm only on `timeout`; report any other error. `wait` prints `next: ...` on stderr with the command that continues it.
- **Answering**: `rookery inbox` shows each item with the exact command that answers it. Desk run questions answer through `runs.mjs answer ... --by user`; `rookery resolve` refuses them with `bridged_card`.
- **Who you are**: `user` is the human and a convention, not access control. An agent never becomes `user` by default. When you relay the user's words, pass `--as user` and the words unchanged. `resolve` needs an explicit `--as` from any other actor.
- **Tasks**: `tasks create`, `claim`, `renew`, `complete`, `fail`, `block`. A claim lasts 30 minutes by default. `tasks run <id> -- <argv>` claims, runs the command with no shell, renews, then completes with verified proof or fails. A claim made through MCP can be completed through the CLI by the same profile. Codex gives the MCP server no session id, so its MCP actor is `mcp:codex-mcp-client` while its shell is `codex:<8>`: when a Codex session claims through MCP and finishes through the CLI, pass `as` on the claim and `--as` (or `ROOKERY_PROFILE`) on the CLI, with the same name.
- **Watchers** (`rookery watch`, config in `<home>/watchers.json`, `--check` to validate) give at-least-once delivery. Pane lines carry ids only, never message text.

## Landmines

- `ROOKERY_REPO`, then a live `do` run's repo, then the git main worktree, then `<home>/repos.json`, then the directory name gives the repo slug. `brief` prints it. Add an alias in `repos.json` when two repos share a directory name.
- A card with no channel goes to `cards/<repo slug>` and needs a slug (`no_repo` otherwise). Over MCP, pass `repo` as an absolute path.
- Write results carry a `cursor`. Use it as `--after` to read only what is new.
