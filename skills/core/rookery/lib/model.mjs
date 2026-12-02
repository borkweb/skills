// model.mjs — the context every command runs in, row-to-object mappers, events, and the expiry sweep.
// The claim token never leaves a task row through these mappers (C3c): only the claim result and the holder check read it.
import { fail } from './errors.mjs';
import { clock } from './store.mjs';
import { jparse } from './util.mjs';

export function makeCtx({ store, env = process.env, actor, step = null, explicit = false, surface = 'cli' }) {
  return { store, env, actor, step, explicit, surface, now: clock(env), cursor: 0 };
}

export const lastCursor = (store) => Number(store.get('SELECT COALESCE(MAX(cursor), 0) AS c FROM events').c);
export const iso = (ms) => new Date(ms).toISOString();

// ---- messages ------------------------------------------------------------------------------------------

export function rowToMessage(r) {
  return {
    id: r.id, channel: r.channel, text: r.text, re: r.re, replyTo: r.reply_to, by: r.by,
    labels: jparse(r.labels, {}), reactions: jparse(r.reactions, {}), attachments: jparse(r.attachments, []),
    blocks: jparse(r.blocks, []), from: null, noSync: true, revision: r.revision, createdAt: r.created_at,
  };
}

// A lapsed claim reads as ready without writing; the next write command sweeps it.
export function messageOf(ctx, row) {
  const m = rowToMessage(row);
  if (m.labels['board.task'] === 'claimed') {
    const t = ctx.store.get('SELECT claim_until FROM tasks WHERE id = ?', row.id);
    if (t && t.claim_until < ctx.now()) m.labels['board.task'] = 'ready';
  }
  return m;
}

export const messageRow = (store, id) => store.get('SELECT * FROM messages WHERE id = ?', id);

export function needMessage(ctx, id) {
  const row = typeof id === 'string' ? messageRow(ctx.store, id) : null;
  if (!row) fail('message_not_found', `no message ${JSON.stringify(String(id).slice(0, 60))}`, 'ids look like msg_...; list a channel with rookery read <channel>');
  return row;
}

export const rootOf = (row) => row.re ?? row.id;

export function emit(ctx, type, { row = null, payload = {}, actor = ctx.actor } = {}) {
  const m = row ? rowToMessage(row) : null;
  const res = ctx.store.run(
    'INSERT INTO events (type, created_at, actor, message_id, channel, re, payload, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    type, iso(ctx.now()), actor, m?.id ?? null, m?.channel ?? null, m ? (m.re ?? m.id) : null, JSON.stringify(payload), m ? JSON.stringify(m) : null,
  );
  ctx.cursor = Number(res.lastInsertRowid);
  return ctx.cursor;
}

export const eventOf = (r) => {
  const e = { cursor: Number(r.cursor), type: r.type, createdAt: r.created_at, payload: jparse(r.payload, {}) };
  if (r.message) e.message = jparse(r.message, null);
  if (r.actor) e.actor = r.actor;
  return e;
};

// The one rule for who may change a label on an existing message. A bridged desk card (rookery.source=runs) names its run and
// question in `run` and `q`, and the inbox builds the answer command from them, so only the bridge changes them. Every path
// that sets or removes a label on an existing message reaches this through applyLabels; the table test in test_inbox.mjs
// ("no write path lets a non-bridge actor change run or q on a bridged card") walks them all.
export const BRIDGE_ACTOR = 'bridge:runs';
export function assertLabelWritable(ctx, existing, keys) {
  if (existing['rookery.source'] === 'runs' && ctx.actor !== BRIDGE_ACTOR && keys.some((k) => k === 'run' || k === 'q')) {
    fail('message_not_owned', 'this message mirrors a desk run; its run and q labels belong to the bridge', 'answer the question in the run instead');
  }
}

// Update labels on a message (internal keys allowed); returns the stored row. emitEvent adds labels.changed.
export function applyLabels(ctx, id, set = {}, unset = [], { event = false } = {}) {
  const row = messageRow(ctx.store, id);
  const labels = jparse(row.labels, {});
  assertLabelWritable(ctx, labels, [...Object.keys(set), ...unset]);
  const changedSet = {};
  const changedUnset = [];
  for (const [k, v] of Object.entries(set)) { if (labels[k] !== v) { labels[k] = v; changedSet[k] = v; } }
  for (const k of unset) { if (k in labels) { delete labels[k]; changedUnset.push(k); } }
  if (!Object.keys(changedSet).length && !changedUnset.length) return row;
  ctx.store.run('UPDATE messages SET labels = ? WHERE id = ?', JSON.stringify(labels), id);
  const next = messageRow(ctx.store, id);
  if (event) emit(ctx, 'labels.changed', { row: next, payload: { set: changedSet, unset: changedUnset } });
  return next;
}

// ---- tasks ---------------------------------------------------------------------------------------------

export const taskRow = (store, id) => store.get('SELECT * FROM tasks WHERE id = ?', id);

// The task object, claim token never included. A lapsed claim reads as ready with no claim.
export function taskView(ctx, t) {
  const lapsed = t.state === 'claimed' && t.claim_until < ctx.now();
  const claimed = t.state === 'claimed' && !lapsed;
  return {
    state: lapsed ? 'ready' : t.state, owner: t.owner, for: t.for_profile, needs: jparse(t.needs, []),
    claim: claimed ? { by: t.claim_by, epoch: t.epoch, until: iso(t.claim_until) } : null,
    leaseMs: t.lease_ms, result: t.result, reason: t.reason, blockKind: t.block_kind, requireVerified: !!t.require_verified,
  };
}

// ---- writes ----------------------------------------------------------------------------------------------

// Move each lapsed claim to ready, in its own transaction, only when a cheap probe finds one.
export function sweepExpired(ctx) {
  const now = ctx.now();
  if (!ctx.store.get("SELECT 1 AS x FROM tasks WHERE state = 'claimed' AND claim_until < ? LIMIT 1", now)) return 0;
  return ctx.store.tx(() => {
    const rows = ctx.store.all("SELECT id, claim_by, epoch FROM tasks WHERE state = 'claimed' AND claim_until < ? ORDER BY id", now);
    for (const t of rows) {
      ctx.store.run("UPDATE tasks SET state = 'ready', token = NULL, claim_by = NULL, claim_until = NULL WHERE id = ?", t.id);
      const row = applyLabels(ctx, t.id, { 'board.task': 'ready' });
      emit(ctx, 'task.expired', { row, payload: { by: t.claim_by, epoch: t.epoch } });
      emit(ctx, 'task.ready', { row });
    }
    return rows.length;
  });
}

// Every write: sweep lapsed claims first (its own commit), then one BEGIN IMMEDIATE transaction.
export function write(ctx, fn) {
  sweepExpired(ctx);
  return ctx.store.tx(fn);
}

// Cancel a task (any state but completed or canceled) and clear its claim. Used by `cancel` and by deleting a task root.
export function cancelTaskRow(ctx, id, reason) {
  const t = taskRow(ctx.store, id);
  if (!t || t.state === 'completed' || t.state === 'canceled') return false;
  ctx.store.run("UPDATE tasks SET state = 'canceled', reason = ?, token = NULL, claim_by = NULL, claim_until = NULL WHERE id = ?", reason, id);
  const row = applyLabels(ctx, id, { 'board.task': 'canceled' });
  emit(ctx, 'task.canceled', { row, payload: { reason } });
  return true;
}
