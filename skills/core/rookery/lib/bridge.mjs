// bridge.mjs — the one-way mirror from skills/core/desk/runs.mjs. runs.mjs stays the source of truth: it calls
// bridge() after its own command succeeded, inside a try/catch, and prints one stderr line if this throws.
// Always writes board `general` as actor bridge:runs, whatever ROOKERY_BOARD says, and gives up on a lock after 1 s.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { slugOfRunRepo } from './actor.mjs';
import { writeCard } from './cards.mjs';
import { insertMessage } from './messages.mjs';
import { applyLabels, makeCtx, write } from './model.mjs';
import { prepareProof } from './proof.mjs';
import { openStore, rookeryHome } from './store.mjs';
import { cut } from './util.mjs';

const ACTOR = 'bridge:runs';
const BUSY_MS = 1000;

// The run id as one channel segment: lower case, each disallowed character becomes -.
// Cut to the segment length with slice, never `cut` (it ends with an ellipsis, which no channel segment allows), and end on a letter or digit.
export const runSlug = (id) => String(id).toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64).replace(/[^a-z0-9]+$/, '') || 'run';

const keyOf = (id, rest) => {
  const key = `run:${id}:${rest}`;
  if (key.length > 128) throw new Error(`the run id ${cut(String(id), 40)} is too long for an idempotency key`);
  return key;
};

const cardByKey = (store, key) => store.get('SELECT * FROM messages WHERE idem_key = ? AND deleted = 0', key);

// info: { dir, rec, qid, by, answer, note }. rec is the run record after the command.
export async function bridge(command, info, env = process.env) {
  if (!['ask', 'answer', 'withdraw', 'set'].includes(command)) return;
  const { rec, dir } = info;
  if (command === 'set' && !(info.signalled && ['done', 'blocked', 'failed'].includes(rec.state))) return;
  // An answer or withdraw has nothing to close when no store exists, and must not create one.
  const store = await openStore({ env, board: 'general', busyMs: BUSY_MS, create: command !== 'answer' && command !== 'withdraw' });
  if (!store) return;
  try {
    const ctx = makeCtx({ store, env, actor: ACTOR, explicit: true });
    const repo = slugOfRunRepo(env, rec.repo);
    const channel = `runs/${runSlug(rec.id)}`;
    const base = { channel, repo: repo ?? undefined, internalLabels: { 'rookery.source': 'runs' } };
    const goal = cut(String(rec.goal ?? '').trim() || `run ${rec.id}`, 2000);

    if (command === 'ask') {
      const q = rec.questions.find((x) => x.id === info.qid);
      if (!q) return;
      writeCard(ctx, {
        ...base, status: 'needs-decision', asked: goal, did: `Asked ${q.id}`, question: q.question, options: q.options, recommendation: q.recommendation,
        labels: { run: rec.id, q: q.id }, idem: keyOf(rec.id, q.id),
      });
      return;
    }

    if (command === 'answer' || command === 'withdraw') {
      const card = cardByKey(store, keyOf(rec.id, info.qid));
      if (!card) return;
      const text = command === 'answer' ? `Answered by ${info.by}: ${info.answer}` : `Withdrawn: ${info.note ?? `withdrew ${info.qid}`}`;
      write(ctx, () => {
        const existing = cardByKey(store, keyOf(rec.id, `${info.qid}:${command}`));
        if (!existing) insertMessage(ctx, { channel: card.channel, text: cut(text, 10_000), re: card.id, idem: keyOf(rec.id, `${info.qid}:${command}`) });
        applyLabels(ctx, card.id, { 'rookery.inbox': 'done' }, [], { event: true });
      });
      return;
    }

    // set --state done|blocked|failed, signalled by runs.mjs itself.
    const summary = String(rec.summary ?? '').trim();
    const card = {
      ...base, status: rec.state, asked: goal, did: cut(summary || `run ${rec.state}`, 4000), labels: { run: rec.id },
      idem: keyOf(rec.id, `state:${rec.signal_revision}`),
    };
    if (rec.delivery) card.next = cut(String(rec.delivery), 2000);
    if (rec.state === 'blocked') card.question = summary || `Run ${rec.id} is blocked.`;
    if (rec.state === 'done') {
      const notes = join(dir, 'notes.md');
      const path = existsSync(notes) ? notes : join(dir, 'run.json');
      const proof = await prepareProof(ctx, { files: [{ path, kind: 'report' }], home: rookeryHome(env) });
      card.proofItems = proof.items;
      card.attachments = proof.attachments;
    }
    writeCard(ctx, card);
  } finally {
    store.close();
  }
}
