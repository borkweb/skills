---
name: handoff
description: Write a handoff document so another agent or a fresh session can continue this work. Use for "handoff", "hand this off", "write a handoff", "continue this in a new session" or "pass this to another agent". For deciding whether to compact or clear, use session-budget. For a card in waystone (a separate ledger tool) that another session or its inbox reads, use the waystone skill.
argument-hint: "What will the next session be used for?"
---

Write a handoff document summarising the current conversation so a fresh agent can continue the work. Create a unique temporary directory with the platform's secure temp helper (for Node, `fs.mkdtempSync(path.join(os.tmpdir(), "handoff-"))`) and write `handoff.md` inside it. Report the absolute path.

If the user passed arguments, treat them as a description of what the next session will focus on and tailor the doc accordingly.

Preserve the actual receiving runtime and resolved role/model configuration under **Key context**. Do not inject orchestration defaults into an unrelated continuation. Writing a handoff does not launch a worker or change the active model.
When continuing a complete run, include its ledger and per-slice result paths
under **Pointers**, and preserve authorization, frozen gates, unresolved rulings,
and agent IDs needed to resume. The receiving Codex must verify agent liveness;
an ID from a previous session is not proof that a worker is still running.

## Document structure

The handoff is read by another agent, so its shape is fixed. Produce exactly these eight sections, in this order, with these headings verbatim. Lead with intent and next steps, not narrative history — a fresh agent should scan top to bottom and start working.

1. `# Handoff: <short title>` — one line naming the work.
2. `## Goal` — what the next session is trying to accomplish, in 1–2 sentences. If args were passed, this reflects them.
3. `## Current state` — what's done and working right now. Bullets, past tense.
4. `## Next steps` — the concrete actions to take next, ordered, each an imperative ("Wire up X", "Run Y"). The most important section: make it actionable from a cold start.
5. `## Open questions / blockers` — unresolved decisions, things waiting on someone, known risks.
6. `## Key context` — the non-obvious things: decisions made and why, gotchas, dead ends already ruled out. Skip anything a fresh agent could read straight from the code or the linked artifacts.
7. `## Pointers` — paths and URLs to the artifacts that hold the detail: PRDs, plans, ADRs, issues, branches, key files (`path:line`). Reference them; don't copy their contents in.
8. `## Suggested skills` — which skills the next session should use, if any, and for what.

## Rules

- Don't duplicate content already captured in other artifacts (PRDs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead — that's what **Pointers** is for.
- If a section has no real content, write `None.` under it rather than padding with filler or inventing items to fill space. An empty **Open questions** is fine; a fabricated one is not.
- Keep it tight. A handoff is a launchpad, not a transcript.
