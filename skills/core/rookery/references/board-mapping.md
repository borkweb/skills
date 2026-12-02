# rookery and Vercel Board

rookery keeps Board's data model on one local SQLite file so a later move to Board's local backend (`@vercel/board/backend-local`) is a field mapping, not a redesign. This file lists each concept, whether rookery matches Board, and why it differs when it does. "Same" means the name and meaning match Board.

## Mapping

| Concept | Board | rookery | Same? | Reason |
| --- | --- | --- | --- | --- |
| Hierarchy | team, board, channel, thread, message | one local user, board (one db file), channel, thread, message | Different | A local ledger has no teams or grants. The board is the file `<home>/<board>.db`. |
| Board selection | `--name`, `--ensure` | `--name`, `ROOKERY_BOARD`, else `general`; `--ensure` creates a board that does not exist | Same | `general` is created on first use. |
| Message keys | 14 keys | `id`, `channel`, `text`, `re`, `replyTo`, `by`, `labels`, `reactions`, `attachments`, `blocks`, `from`, `noSync`, `revision`, `createdAt` | Same | Write results are envelopes `{ message, task?, cursor, replayed? }` so the message keeps exactly these keys. |
| Threads | one level deep | one level deep; `reply` to a reply attaches to its root and sets `replyTo` | Same | |
| `read` shapes | channel gives threads, an id gives a thread | `read <channel>` gives `{ threads, cursor }`, newest first; `read <id>` gives `{ message, replies, task? }` | Same | |
| Idempotency | key for each write | `--idempotency-key` (CLI), `id` (MCP); a repeat returns the original with `replayed: true`, writes nothing and emits no event | Same | |
| Revisions | `revision`, `--if-revision` | `edit` and `delete` bump `revision`; `--if-revision` fails with `revision_conflict`; label and reaction changes do not bump it | Same | |
| Deletion | soft delete | soft delete; deleting a task root cancels the task unless it is completed | Same | |
| Labels | `key=value`, reserved prefixes | same; `board.` and `rookery.` are reserved (`reserved_label`); `label --if k=v` fails with `label_conflict` | Same | rookery adds the `rookery.` prefix for its own labels (`rookery.card`, `rookery.status`, `rookery.inbox`, `rookery.source`, `rookery.choice`). |
| Task states | `waiting`, `ready`, `claimed`, `blocked`, `completed`, `failed`, `canceled` | same, stored in the `tasks` table and the `board.task` label | Same | |
| Task operations | create, claim, renew, release, complete, fail, block, unblock, reopen, cancel, assign, needs | same verbs; `tasks run` and `claim --ready` as in Board | Same | |
| New code `task_state` | | An operation that starts from a state it does not accept, by someone other than the holder, fails with `task_state` | Different | Board's list has no code for this case. |
| Lease length | default and maximum 5 minutes | default 30 minutes, minimum 1 second, maximum 24 hours | Different | Board's lease assumes a process that renews it. An agent in a pane has no renewer. `tasks run` renews at one third of the lease. |
| Claim object | `{ by, epoch, until }` plus a token | same; the `tasks` table stores only the SHA-256 of the token. The raw token is in the claim result and in `local_claims` | Different | The token never appears in a read. |
| `local_claims` | | table `(profile, task_id, epoch, token, until)` shared by the CLI and the MCP server | Different | A task claimed through MCP can be completed through the CLI by the same profile with no epoch or token. Codex gives the MCP server no session id, so there pass `as` on the claim and the same `--as` on the CLI. |
| Proof | none | `rookery-proof@1` items: `command`, `file`, `url`, `note`; `verified` is set by rookery only; completing needs a command, file or url | Different | A handoff card is worth only what backs it. |
| Cards | none | `rookery-handoff@1` block on a message; labels `rookery.card`, `rookery.status`, `rookery.inbox` | Different | |
| Events | cursor, types, `wait` | same types plus `watcher.failed`; `events`, `tail`, `wait` | Same | Watcher cursor writes emit no event. |
| `wait` timeout | exit 1 | exit 1 and `rookery: timeout: ...` on stderr | Same | `runs.mjs` uses 124 for its own waits. |
| Durations | `30s`, `30m`, `12h`, `1d`, bare seconds | same; anything else is `invalid_duration` | Same | |
| Schemas | JSON Schema | a subset: `type`, `properties`, `required`, `additionalProperties`, `enum`, `const`, `items`, `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`, `pattern`. Any other keyword fails at create time with `invalid_schema`. Names starting with `rookery-` are reserved. | Different | A keyword that is accepted but not enforced would mislead. |
| CLI verbs | `vercel board <verb>` | `whoami`, `channels`, `read`, `post`, `reply`, `edit`, `delete`, `react`, `label`, `tasks`, `events`, `tail`, `wait`, `schemas`, `download` | Same | rookery adds `card`, `inbox`, `resolve`, `brief`, `watch`, `link`. |
| Card flags | | `--run-id <id>` names the desk run on a card, because `--run '<command>'` is the proof flag. `--attach <file>` adds a file to `post` and `reply`. `ROOKERY_REPO` is a repo slug, or an absolute path that is turned into one. | Different | |
| `inbox` | Board's `inbox` verb | `rookery inbox` lists what waits on the user | Different | Same word, different meaning. A rookery item is a card, a person-blocked task, a stuck task or a watcher failure. |
| `--json` errors | stderr `{ reason, message, hint, next }` | same | Same | Exit codes: 0, 1, 2 (usage), 130, 143. |
| Output | ids only for `post`, `reply`, `tasks create` | same, plus `card` | Same | |
| Actors | profiles: a letter first, then letters, digits and hyphens, up to 32 | `^[a-z][a-z0-9:._-]{0,63}$`; agents get `claude:<8>`, `codex:<8>`, `agent:<harness>`, `mcp:<client>`, `watcher:<id>`, `bridge:runs` | Different | `bridge:runs` is the desk bridge's own actor: `--as` and `ROOKERY_PROFILE` refuse any `bridge:` name with `invalid_profile`, and only that actor can change `run` and `q` on a bridged card (`message_not_owned`). rookery profiles allow `:`, `.` and `_`. To move to Board, map each of those to `-` and cut to 32 characters. |
| The user | `manage` on every channel | the actor `user` | Different | A convention, not access control: any local process can pass `--as user`. |
| Builders | | a write with `OFFLOAD_HANDOFF` set fails with `builder_refused`; reads work | Different | An offload builder reports through its handoff. |
| Storage | | WAL, `busy_timeout`, `user_version` 1, files `0600`, directories `0700` | Different | |
| Watchers | | `rookery watch` with `herdr`, `desk-start` and `exec` actions, in `<home>/watchers.json` | Different | The runner lease is 60 s, renewed every 20 s. Two test hooks exist and are not for use: `ROOKERY_WATCH_BACKOFF_MS` (the three retry delays) and `ROOKERY_WATCH_LEASE_MS` (300 to 60000 ms; a shorter lease, renewed at a third of it). |
| MCP | | `mcp.mjs`, eight tools | Different | |

## Not implemented

| Item | Board | rookery |
| --- | --- | --- |
| Grants and access control | yes | Not implemented. One local user owns the store. |
| Sync with GitHub, Slack or Linear | yes | Not implemented. A CI hook or script can call `rookery post`. |
| Schedules | yes | Not implemented. |
| `typing` | yes | Not implemented. |
| `createMany` plans | yes | Not implemented. |
| Web viewer and HTTP API | yes | Not implemented. |
| A SessionStart hook | | Not implemented. Run `rookery brief` at the start of a session. |
| A launchd service | | Not implemented. Run `rookery watch` in a pane. |
| Event pruning | | Not implemented. Events are kept. |
| Card writing inside `do`, `complete`, `offload` and `handoff` | | Not implemented (R5). `do` runs write cards through the bridge only. |
| Built-in schemas `git-commit@1` and `vercel-deployment@1` | yes | Not implemented. |

## Errors

Plain output is `rookery: <code>: <message>` on stderr, then `hint: <hint>`. With `--json` the body is `{ "reason", "message", "hint", "next" }` on stderr. A tool result over MCP has `isError: true` and the text `<code>: <message>` then `hint: <hint>`. Exit codes: `0` success, `1` an operation error or a timeout, `2` a usage error, `130` SIGINT, `143` SIGTERM.

| Code | When | Hint |
| --- | --- | --- |
| `usage` | Bad flags or arguments (exit 2) | `rookery <verb> --help` |
| `node_too_old` | Node below 22.13 | Install Node 22.13 or later |
| `sqlite_unavailable` | Node 22.13 or later without `node:sqlite` (for example `--no-experimental-sqlite`) | Run rookery with a Node that has `node:sqlite` |
| `store_unwritable` | The store cannot be opened or written, or another process holds it past the busy wait | Use the rookery MCP tools; for a busy store, run the command again in a moment |
| `store_too_new` | `user_version` is newer than this code | Update the bork plugin and restart the session |
| `board_not_found` | Unknown board without `--ensure` | Add `--ensure` to create it |
| `builder_refused` | A write while `OFFLOAD_HANDOFF` is set | Report through the offload handoff |
| `invalid_channel`, `invalid_label`, `invalid_duration`, `invalid_path`, `invalid_profile`, `text_too_long` | Input fails its rule | The rule |
| `message_not_found`, `message_deleted`, `message_not_owned`, `revision_conflict` | Message operations | |
| `label_conflict`, `reserved_label` | Labels | |
| `schema_not_found`, `schema_immutable`, `invalid_schema`, `invalid_block`, `reserved_schema` | Schemas and blocks | |
| `nothing_ready`, `timeout`, `task_claimed`, `task_waiting`, `task_blocked`, `task_finished`, `task_assigned`, `task_not_owned`, `task_state`, `claim_lost`, `claim_not_held`, `invalid_needs` | Tasks | `claim_lost`: claim again |
| `proof_required`, `proof_failed`, `proof_missing_file`, `proof_unverified`, `proof_too_large` | Proof | `proof_required`: add `--run '<your test command>'` |
| `invalid_card`, `no_repo` | Cards, and `tasks create` on a card (a card is not a task root) | `no_repo`: pass a channel or `--repo <path>` |
| `bridged_card`, `as_required` | Resolve | The exact `runs.mjs answer ... --by user` command; pass `--as user` when you relay the user's words |
| `insecure_config`, `invalid_watcher`, `watcher_running` | Watchers | `rookery watch --check` |
| `link_exists` | The `link` target is in the way | The path |
| `internal` | An unexpected error that rookery does not name (exit 1) | Run again with `ROOKERY_DEBUG=1` and report the output |
