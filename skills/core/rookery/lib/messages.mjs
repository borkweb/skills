// messages.mjs — post, reply, edit, delete, react, label, read. Board's message model, local.
import { fail, usage } from './errors.mjs';
import { applyLabels, cancelTaskRow, emit, iso, lastCursor, messageOf, messageRow, needMessage, rootOf, taskRow, taskView, write } from './model.mjs';
import { checkBlockData, isReservedName, needSchema } from './schemas.mjs';
import { checkChannel, checkIdemKey, checkLabelKey, checkLabelValue, checkLabels, checkText, jparse, MAX_ATTACHMENTS, newId, parseSchemaRef } from './util.mjs';

const isUser = (ctx) => ctx.actor === 'user';
const notDeleted = (row) => { if (row.deleted) fail('message_deleted', `${row.id} is deleted`, 'a deleted message takes no writes'); return row; };

export const blockSummary = (b) => `${b.schema}@${b.version}: ${JSON.stringify(b.data).slice(0, 160)}`;

// Raw blocks from a caller: [{ schema: 'name@v', data }]. A rookery-* schema is reserved (C6e).
export function userBlocks(store, raw) {
  return (raw ?? []).map((b) => {
    const { name, version } = parseSchemaRef(b.schema);
    if (isReservedName(name)) fail('reserved_schema', `${name} is reserved`, 'only card, tasks complete and the bridge write rookery- blocks');
    const schema = needSchema(store, b.schema);
    checkBlockData(schema, b.data);
    return { schema: name, version, data: b.data };
  });
}

// Insert one message and its event. Callers hold the transaction. Returns the stored row.
export function insertMessage(ctx, { channel, text, re = null, replyTo = null, labels = {}, blocks = [], attachments = [], idem = null }) {
  const id = newId(ctx.now());
  ctx.store.run(
    'INSERT INTO messages (id, channel, text, re, reply_to, by, labels, blocks, attachments, created_at, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, channel, text, re, replyTo, ctx.actor, JSON.stringify(labels), JSON.stringify(blocks), JSON.stringify(attachments), iso(ctx.now()), idem,
  );
  const row = messageRow(ctx.store, id);
  emit(ctx, 'message.posted', { row });
  return row;
}

const replayOf = (ctx, row) => {
  const c = ctx.store.get("SELECT MIN(cursor) AS c FROM events WHERE message_id = ? AND type = 'message.posted'", row.id);
  return { message: messageOf(ctx, row), cursor: Number(c?.c ?? lastCursor(ctx.store)), replayed: true };
};

// post (channel) and reply (replyTo id). labels: user labels. internalLabels: rookery.* / board.* set by rookery.
export function createMessage(ctx, o) {
  const text = checkText(o.text);
  const idem = checkIdemKey(o.idem);
  const labels = { ...checkLabels(o.labels), ...(o.internalLabels ?? {}) };
  const blocks = o.blocks ?? userBlocks(ctx.store, o.userBlocks);
  const attachments = o.attachments ?? [];
  if (attachments.length > MAX_ATTACHMENTS) fail('usage', `${attachments.length} attachments`, `at most ${MAX_ATTACHMENTS} attachments for each message`);
  if (!o.replyTo) checkChannel(o.channel);
  const finalText = text || (blocks[0] ? blockSummary(blocks[0]) : '');
  if (!finalText && !attachments.length) usage('a message needs text, a block or an attachment');
  return write(ctx, () => {
    if (idem) {
      const prior = ctx.store.get('SELECT * FROM messages WHERE idem_key = ?', idem);
      if (prior) return replayOf(ctx, prior);
    }
    let channel = o.channel;
    let re = null;
    let replyTo = null;
    if (o.replyTo) {
      const target = notDeleted(needMessage(ctx, o.replyTo));
      channel = target.channel;
      re = rootOf(target);
      replyTo = target.re ? target.id : null;
    }
    const row = insertMessage(ctx, { channel, text: finalText, re, replyTo, labels, blocks, attachments, idem });
    return { message: messageOf(ctx, row), cursor: ctx.cursor };
  });
}

export function editMessage(ctx, id, text, { ifRevision } = {}) {
  const t = checkText(text, { required: true });
  return write(ctx, () => {
    const row = notDeleted(needMessage(ctx, id));
    if (row.by !== ctx.actor && !isUser(ctx)) fail('message_not_owned', `${id} was written by ${row.by}`, 'only the author or user can edit or delete a message');
    if (ifRevision !== undefined && Number(ifRevision) !== row.revision) fail('revision_conflict', `${id} is at revision ${row.revision}, not ${ifRevision}`, 'read it again and retry');
    ctx.store.run('UPDATE messages SET text = ?, revision = revision + 1 WHERE id = ?', t, id);
    emit(ctx, 'message.edited', { row: messageRow(ctx.store, id) });
    return { message: messageOf(ctx, messageRow(ctx.store, id)), cursor: ctx.cursor };
  });
}

export function deleteMessage(ctx, id, { ifRevision } = {}) {
  return write(ctx, () => {
    const row = notDeleted(needMessage(ctx, id));
    if (row.by !== ctx.actor && !isUser(ctx)) fail('message_not_owned', `${id} was written by ${row.by}`, 'only the author or user can edit or delete a message');
    if (ifRevision !== undefined && Number(ifRevision) !== row.revision) fail('revision_conflict', `${id} is at revision ${row.revision}, not ${ifRevision}`, 'read it again and retry');
    ctx.store.run("UPDATE messages SET text = '', blocks = '[]', attachments = '[]', revision = revision + 1, deleted = 1 WHERE id = ?", id);
    applyLabels(ctx, id, { 'rookery.deleted': 'true', 'rookery.inbox': 'done' });
    emit(ctx, 'message.deleted', { row: messageRow(ctx.store, id) });
    cancelTaskRow(ctx, id, 'the task message was deleted');
    return { message: messageOf(ctx, messageRow(ctx.store, id)), cursor: ctx.cursor };
  });
}

export function reactMessage(ctx, id, emoji, { remove = false } = {}) {
  if (typeof emoji !== 'string' || !emoji || /\s/.test(emoji) || Buffer.byteLength(emoji) > 64) usage('an emoji is 1 to 64 bytes with no spaces');
  return write(ctx, () => {
    const row = notDeleted(needMessage(ctx, id));
    const reactions = jparse(row.reactions, {});
    const list = reactions[emoji] ?? [];
    const has = list.includes(ctx.actor);
    if (remove ? has : !has) {
      const next = remove ? list.filter((a) => a !== ctx.actor) : [...list, ctx.actor];
      if (next.length) reactions[emoji] = next; else delete reactions[emoji];
      ctx.store.run('UPDATE messages SET reactions = ? WHERE id = ?', JSON.stringify(reactions), id);
      emit(ctx, 'reactions.changed', { row: messageRow(ctx.store, id), payload: { emoji, actor: ctx.actor, removed: remove } });
    }
    return { message: messageOf(ctx, messageRow(ctx.store, id)), cursor: ctx.cursor };
  });
}

// label <id> k=v ... [--unset k] [--if k=v] [--if-unset k]
export function labelMessage(ctx, id, { set = {}, unset = [], ifEq = {}, ifUnset = [] } = {}) {
  const s = checkLabels(set);
  for (const k of unset) checkLabelKey(k);
  for (const [k, v] of Object.entries(ifEq)) { checkLabelKey(k, { internal: true }); checkLabelValue(v); }
  return write(ctx, () => {
    const row = notDeleted(needMessage(ctx, id));
    const labels = jparse(row.labels, {});
    // A bridged desk card names its run and question in `run` and `q`; only the bridge changes them.
    if (labels['rookery.source'] === 'runs' && ctx.actor !== 'bridge:runs' && ['run', 'q'].some((k) => k in s || unset.includes(k))) {
      fail('message_not_owned', `${id} mirrors a desk run; its run and q labels belong to the bridge`, 'answer the question in the run instead');
    }
    for (const [k, v] of Object.entries(ifEq)) if (labels[k] !== v) fail('label_conflict', `${k} is ${labels[k] === undefined ? 'not set' : JSON.stringify(labels[k])}, not ${JSON.stringify(v)}`, 'read the message and retry');
    for (const k of ifUnset) if (k in labels) fail('label_conflict', `${k} is already set`, 'read the message and retry');
    const next = applyLabels(ctx, id, s, unset, { event: true });
    return { message: messageOf(ctx, next), cursor: ctx.cursor };
  });
}

// ---- reads (never write) ------------------------------------------------------------------------------------

function labelsMatch(labels, want) {
  return Object.entries(want).every(([k, v]) => labels[k] === v);
}

export function readChannel(ctx, channel, { by, labels = {}, text, limit = 20, before } = {}) {
  const subtree = channel.endsWith('/');
  const base = subtree ? channel.slice(0, -1) : channel;
  checkChannel(base);
  const prefix = `${base}/`;
  const rows = ctx.store.all(
    subtree
      ? 'SELECT * FROM messages WHERE re IS NULL AND (channel = ? OR substr(channel, 1, ?) = ?) ORDER BY seq DESC'
      : 'SELECT * FROM messages WHERE re IS NULL AND channel = ? ORDER BY seq DESC',
    ...(subtree ? [base, prefix.length, prefix] : [base]),
  );
  const beforeSeq = before ? needMessage(ctx, before).seq : Infinity;
  const threads = [];
  for (const r of rows) {
    if (r.seq >= beforeSeq) continue;
    const m = messageOf(ctx, r);
    if (by && m.by !== by) continue;
    if (text && !m.text.toLowerCase().includes(String(text).toLowerCase())) continue;
    if (!labelsMatch(m.labels, labels)) continue;
    const agg = ctx.store.get('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM messages WHERE re = ?', r.id);
    const t = taskRow(ctx.store, r.id);
    threads.push({ message: m, replyCount: Number(agg.n), lastReplyAt: agg.last ?? null, ...(t ? { task: taskView(ctx, t) } : {}) });
    if (threads.length >= limit) break;
  }
  return { threads, cursor: lastCursor(ctx.store) };
}

export function readThread(ctx, id) {
  const row = needMessage(ctx, id);
  const replies = row.re ? [] : ctx.store.all('SELECT * FROM messages WHERE re = ? ORDER BY seq', id).map((r) => messageOf(ctx, r));
  const t = row.re ? null : taskRow(ctx.store, id);
  return { message: messageOf(ctx, row), replies, ...(t ? { task: taskView(ctx, t) } : {}), cursor: lastCursor(ctx.store) };
}

export function listChannels(ctx) {
  const rows = ctx.store.all('SELECT channel, COUNT(*) AS count FROM messages GROUP BY channel ORDER BY channel');
  return { channels: rows.map((r) => ({ channel: r.channel, count: Number(r.count) })) };
}

