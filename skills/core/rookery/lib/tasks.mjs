// tasks.mjs — tasks are thread roots with state in the label board.task. Claims carry an epoch and a token;
// holder operations check the pair and the lease, never the actor. Every operation checks in the order
// finished, wrong state, assigned, claim, owner (the spec's error precedence).
import { createHash, timingSafeEqual } from 'node:crypto';
import { fail, usage } from './errors.mjs';
import { applyLabels, cancelTaskRow, emit, iso, lastCursor, messageOf, messageRow, needMessage, sweepExpired, taskRow, taskView, write } from './model.mjs';
import { insertMessage } from './messages.mjs';
import { checkProofRules, proofBlock } from './proof.mjs';
import { checkChannel, checkIdemKey, checkLabels, checkProfile, checkText, jparse, newToken } from './util.mjs';

export const DEFAULT_LEASE_MS = 30 * 60_000;
export const MIN_LEASE_MS = 1000;
export const MAX_LEASE_MS = 24 * 3_600_000;
export const clampLease = (ms) => Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, ms));

const FINISHED = new Set(['completed', 'failed', 'canceled']);
// operation -> the states it starts from; a finished state outside this list is task_finished.
const FROM = {
  claim: ['ready'], renew: ['claimed'], release: ['claimed'], complete: ['claimed'], fail: ['claimed'], block: ['claimed'],
  unblock: ['blocked'], reopen: ['failed'], cancel: ['waiting', 'ready', 'claimed', 'blocked', 'failed'],
  assign: ['waiting', 'ready', 'claimed', 'blocked'], needs: ['waiting', 'ready'],
};
const HOLDER = new Set(['renew', 'release', 'complete', 'fail', 'block']);
const OWNER = new Set(['unblock', 'reopen', 'cancel', 'assign', 'needs']);

const setState = (ctx, id, state, fields = {}) => {
  const cols = Object.keys(fields);
  ctx.store.run(`UPDATE tasks SET state = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`, state, ...cols.map((c) => fields[c]), id);
  return applyLabels(ctx, id, { 'board.task': state });
};
const clearClaim = { token: null, claim_by: null, claim_until: null };

// The tasks table keeps only the hash of a claim token; the raw token lives in the claim result and in local_claims.
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');
const sameToken = (given, storedHash) => typeof storedHash === 'string' && timingSafeEqual(Buffer.from(hashToken(given)), Buffer.from(storedHash));

function needsMet(store, needs) {
  return needs.every((n) => taskRow(store, n)?.state === 'completed');
}

function readyOrWaiting(ctx, needs) { return needsMet(ctx.store, needs) ? 'ready' : 'waiting'; }

// ---- guard: the shared precedence for every operation on an existing task --------------------------------

function guard(ctx, op, id, { epoch, token } = {}) {
  sweepExpired(ctx);
  const row = needMessage(ctx, id);
  const t = taskRow(ctx.store, id);
  if (!t) fail('message_not_found', `${id} is not a task`, 'create one with rookery tasks create <id>');
  const from = FROM[op];
  if (FINISHED.has(t.state) && !from.includes(t.state)) fail('task_finished', `${id} is ${t.state}`, t.state === 'failed' ? 'reopen it with rookery tasks reopen' : 'a finished task takes no more operations');
  if (op === 'claim') {
    if (t.state === 'waiting') fail('task_waiting', `${id} waits on other tasks`, 'see its needs with rookery read <id> --json');
    if (t.state === 'blocked') fail('task_blocked', `${id} is blocked`, 'the owner can unblock it');
    if (t.state === 'claimed') fail('task_claimed', `${id} is claimed by ${t.claim_by}`, 'claim another task, or wait for the lease to lapse');
    if (t.for_profile && t.for_profile !== ctx.actor) fail('task_assigned', `${id} is assigned to ${t.for_profile}`, 'only the assigned profile can claim it');
    return { row, t };
  }
  if (HOLDER.has(op)) {
    const local = ctx.store.get('SELECT epoch, token FROM local_claims WHERE profile = ? AND task_id = ?', ctx.actor, id);
    const e = epoch ?? local?.epoch;
    const k = token ?? local?.token;
    if (e === undefined || e === null || !k) fail('claim_not_held', `${ctx.actor} holds no claim on ${id}`, 'claim it first, or pass --epoch and --token');
    if (t.state !== 'claimed' || t.claim_until < ctx.now() || Number(e) !== t.epoch || !sameToken(String(k), t.token)) {
      fail('claim_lost', `the claim on ${id} is not held any more`, 'claim it again');
    }
    return { row, t };
  }
  if (!from.includes(t.state)) fail('task_state', `${op} needs a task that is ${from.join(' or ')}, and ${id} is ${t.state}`, 'read the task state with rookery read <id> --json');
  if (OWNER.has(op) && ctx.actor !== t.owner && ctx.actor !== 'user') fail('task_not_owned', `${id} is owned by ${t.owner}`, 'only the owner or user can do this');
  return { row, t };
}

const forget = (ctx, id) => ctx.store.run('DELETE FROM local_claims WHERE task_id = ?', id);

// ---- needs -------------------------------------------------------------------------------------------------

function checkNeeds(ctx, id, needs) {
  const list = [...new Set(needs)];
  for (const n of list) {
    if (typeof n !== 'string' || !taskRow(ctx.store, n)) fail('invalid_needs', `${JSON.stringify(String(n).slice(0, 60))} is not a task`, 'a need is the id of an existing task');
    if (n === id) fail('invalid_needs', `${id} cannot need itself`, 'remove the id from the needs');
  }
  if (id) {
    const seen = new Set();
    const walk = (n) => {
      if (n === id) fail('invalid_needs', `these needs make a cycle through ${id}`, 'break the cycle');
      if (seen.has(n)) return;
      seen.add(n);
      for (const m of jparse(taskRow(ctx.store, n)?.needs ?? '[]', [])) walk(m);
    };
    list.forEach(walk);
  }
  return list;
}

// ---- create ------------------------------------------------------------------------------------------------

function claimInTx(ctx, id, leaseMs) {
  const t = taskRow(ctx.store, id);
  const lease = leaseMs === undefined ? t.lease_ms : clampLease(leaseMs);
  const epoch = t.epoch + 1;
  const token = newToken();
  const until = ctx.now() + lease;
  const row = setState(ctx, id, 'claimed', { epoch, token: hashToken(token), claim_by: ctx.actor, claim_until: until, lease_ms: lease });
  ctx.store.run(
    'INSERT INTO local_claims (profile, task_id, epoch, token, until) VALUES (?, ?, ?, ?, ?) ON CONFLICT (profile, task_id) DO UPDATE SET epoch = excluded.epoch, token = excluded.token, until = excluded.until',
    ctx.actor, id, epoch, token, until,
  );
  emit(ctx, 'task.claimed', { row, payload: { by: ctx.actor, epoch, until: iso(until), leaseMs: lease } });
  return { message: messageOf(ctx, row), task: taskView(ctx, taskRow(ctx.store, id)), epoch, token, until: iso(until), leaseMs: lease, cursor: ctx.cursor };
}

const taskResult = (ctx, id, extra = {}) => ({ message: messageOf(ctx, messageRow(ctx.store, id)), task: taskView(ctx, taskRow(ctx.store, id)), ...extra, cursor: ctx.cursor });

// create <channel> [text] | create <id> (an existing root becomes a task).
export function createTask(ctx, o) {
  const idem = checkIdemKey(o.idem);
  const forProfile = o.for ? checkProfile(o.for) : null;
  const labels = checkLabels(o.labels);
  const text = checkText(o.text);
  if (!o.id) { checkChannel(o.channel); if (!text) usage('a task needs text'); }
  return write(ctx, () => {
    if (idem) {
      const prior = ctx.store.get('SELECT id FROM tasks WHERE idem_key = ?', idem);
      if (prior) return taskResult(ctx, prior.id, { replayed: true });
    }
    let id = o.id;
    if (id) {
      const row = needMessage(ctx, id);
      if (row.re || row.deleted) fail('invalid_needs', `${id} is not a thread root`, 'a task is a thread root');
      if (taskRow(ctx.store, id)) return taskResult(ctx, id, { replayed: true });
      if (jparse(row.labels, {})['rookery.card']) fail('invalid_card', `${id} is a card, not a task root`, 'a card is answered with resolve; create a task from a plain message');
    }
    const needs = checkNeeds(ctx, id ?? null, o.needs ?? []);
    const state = readyOrWaiting(ctx, needs);
    if (o.claim && state !== 'ready') fail('task_waiting', 'a task that waits on other tasks cannot be claimed at create', 'create it without --claim');
    let row;
    if (id) row = applyLabels(ctx, id, { ...labels, ...(o.internalLabels ?? {}), 'board.task': state }, [], { event: true });
    else {
      row = insertMessage(ctx, { channel: o.channel, text, labels: { ...labels, ...(o.internalLabels ?? {}), 'board.task': state }, blocks: o.blocks ?? [], attachments: o.attachments ?? [] });
      id = row.id;
    }
    ctx.store.run(
      'INSERT INTO tasks (id, state, owner, for_profile, needs, lease_ms, require_verified, idem_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, state, ctx.actor, forProfile, JSON.stringify(needs), DEFAULT_LEASE_MS, o.requireVerified ? 1 : 0, idem,
    );
    emit(ctx, 'task.created', { row: messageRow(ctx.store, id), payload: { state, needs } });
    if (state === 'ready') emit(ctx, 'task.ready', { row: messageRow(ctx.store, id) });
    if (o.claim) return { ...claimInTx(ctx, id, o.lease) };
    return taskResult(ctx, id);
  });
}

// ---- claim -------------------------------------------------------------------------------------------------

export function claimTask(ctx, id, { lease } = {}) {
  return write(ctx, () => { guard(ctx, 'claim', id); return claimInTx(ctx, id, lease); });
}

const channelMatch = (channel, want) => (want.endsWith('/') ? channel === want.slice(0, -1) || channel.startsWith(want) : channel === want);

// claim --ready <channel>: the oldest ready task that matches; one transaction, so two claimers never get one task.
export function claimReady(ctx, { channel, labels = {}, from, lease }) {
  checkChannel(channel.replace(/\/$/, ''));
  checkLabels(labels);
  return write(ctx, () => {
    const rows = ctx.store.all("SELECT m.* FROM tasks t JOIN messages m ON m.id = t.id WHERE t.state = 'ready' ORDER BY m.seq");
    for (const m of rows) {
      const t = taskRow(ctx.store, m.id);
      const lb = jparse(m.labels, {});
      if (!channelMatch(m.channel, channel)) continue;
      if (!Object.entries(labels).every(([k, v]) => lb[k] === v)) continue;
      if (from && t.owner !== from) continue;
      if (t.for_profile && t.for_profile !== ctx.actor) continue;
      return claimInTx(ctx, m.id, lease);
    }
    return fail('nothing_ready', `no ready task in ${channel}`, 'create one, or wait with --wait <duration>');
  });
}

export function renewTask(ctx, id, { lease, epoch, token } = {}) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'renew', id, { epoch, token });
    const ms = lease === undefined ? t.lease_ms : clampLease(lease);
    const until = ctx.now() + ms;
    ctx.store.run('UPDATE tasks SET claim_until = ?, lease_ms = ? WHERE id = ?', until, ms, id);
    ctx.store.run('UPDATE local_claims SET until = ? WHERE task_id = ? AND epoch = ?', until, id, t.epoch);
    emit(ctx, 'task.renewed', { row: messageRow(ctx.store, id), payload: { by: t.claim_by, epoch: t.epoch, until: iso(until), leaseMs: ms } });
    return { message: messageOf(ctx, messageRow(ctx.store, id)), task: taskView(ctx, taskRow(ctx.store, id)), epoch: t.epoch, until: iso(until), leaseMs: ms, cursor: ctx.cursor };
  });
}

export function releaseTask(ctx, id, creds = {}) {
  return write(ctx, () => {
    guard(ctx, 'release', id, creds);
    const row = setState(ctx, id, 'ready', clearClaim);
    forget(ctx, id);
    emit(ctx, 'task.released', { row });
    emit(ctx, 'task.ready', { row });
    return taskResult(ctx, id);
  });
}

// complete: the proof items were prepared before this transaction; the rules and the claim are checked inside it.
export function completeTask(ctx, id, { text, items = [], attachments = [], epoch, token } = {}) {
  const body = checkText(text);
  return write(ctx, () => {
    const { row, t } = guard(ctx, 'complete', id, { epoch, token });
    checkProofRules(items, { requireVerified: !!t.require_verified, status: 'done' });
    const reply = insertMessage(ctx, { channel: row.channel, text: body || 'Completed.', re: id, blocks: items.map(proofBlock), attachments });
    const done = setState(ctx, id, 'completed', { ...clearClaim, result: reply.id });
    forget(ctx, id);
    emit(ctx, 'task.completed', { row: done, payload: { result: reply.id } });
    for (const w of ctx.store.all("SELECT id, needs FROM tasks WHERE state = 'waiting' ORDER BY id")) {
      const needs = jparse(w.needs, []);
      if (needs.includes(id) && needsMet(ctx.store, needs)) {
        emit(ctx, 'task.ready', { row: setState(ctx, w.id, 'ready') });
      }
    }
    return taskResult(ctx, id, { result: reply.id });
  });
}

function reasoned(op, event, state) {
  return (ctx, id, reason, { creds = {}, kind } = {}) => {
    const r = checkText(reason, { required: true });
    return write(ctx, () => {
      guard(ctx, op, id, creds);
      const row = setState(ctx, id, state, { ...clearClaim, reason: r, block_kind: kind ?? null });
      forget(ctx, id);
      emit(ctx, event, { row, payload: { reason: r, ...(kind ? { kind } : {}) } });
      return taskResult(ctx, id);
    });
  };
}
export const failTask = reasoned('fail', 'task.failed', 'failed');
const blockTask_ = reasoned('block', 'task.blocked', 'blocked');
export function blockTask(ctx, id, reason, { creds = {}, kind = 'person' } = {}) {
  if (!['person', 'external'].includes(kind)) usage('--kind is person or external');
  return blockTask_(ctx, id, reason, { creds, kind });
}

export function unblockTask(ctx, id) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'unblock', id);
    const state = readyOrWaiting(ctx, jparse(t.needs, []));
    const row = setState(ctx, id, state, { block_kind: null, reason: null });
    emit(ctx, 'task.unblocked', { row });
    if (state === 'ready') emit(ctx, 'task.ready', { row });
    return taskResult(ctx, id);
  });
}

export function reopenTask(ctx, id) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'reopen', id);
    const state = readyOrWaiting(ctx, jparse(t.needs, []));
    const row = setState(ctx, id, state, { reason: null, block_kind: null });
    emit(ctx, 'task.reopened', { row });
    if (state === 'ready') emit(ctx, 'task.ready', { row });
    return taskResult(ctx, id);
  });
}

export function cancelTask(ctx, id, reason) {
  const r = checkText(reason, { required: true });
  return write(ctx, () => {
    guard(ctx, 'cancel', id);
    cancelTaskRow(ctx, id, r);
    forget(ctx, id);
    return taskResult(ctx, id);
  });
}

export function assignTask(ctx, id, profile) {
  const p = profile === null ? null : checkProfile(profile);
  return write(ctx, () => {
    guard(ctx, 'assign', id);
    ctx.store.run('UPDATE tasks SET for_profile = ? WHERE id = ?', p, id);
    emit(ctx, 'task.assigned', { row: messageRow(ctx.store, id), payload: { for: p } });
    return taskResult(ctx, id);
  });
}

export function setNeeds(ctx, id, needs) {
  return write(ctx, () => {
    const { t } = guard(ctx, 'needs', id);
    const list = checkNeeds(ctx, id, needs);
    const state = readyOrWaiting(ctx, list);
    ctx.store.run('UPDATE tasks SET needs = ? WHERE id = ?', JSON.stringify(list), id);
    emit(ctx, 'task.needs', { row: messageRow(ctx.store, id), payload: { needs: list } });
    if (state !== t.state) {
      const row = setState(ctx, id, state);
      if (state === 'ready') emit(ctx, 'task.ready', { row });
    }
    return taskResult(ctx, id);
  });
}

// ---- reads ---------------------------------------------------------------------------------------------------

export function listTasks(ctx, { channel, states, forProfile, repo } = {}) {
  const rows = ctx.store.all('SELECT m.* FROM tasks t JOIN messages m ON m.id = t.id ORDER BY m.seq');
  const tasks = [];
  for (const m of rows) {
    if (channel && !channelMatch(m.channel, channel)) continue;
    const view = taskView(ctx, taskRow(ctx.store, m.id));
    if (states?.length && !states.includes(view.state)) continue;
    if (forProfile && view.for !== forProfile) continue;
    const message = messageOf(ctx, m);
    if (repo && message.labels.repo !== repo) continue;
    tasks.push({ message, task: view });
  }
  return { tasks, cursor: lastCursor(ctx.store) };
}

// Waiters on a failed or canceled need stay waiting (R10); the inbox lists them as stuck.
export function stuckTasks(ctx) {
  return listTasks(ctx, { states: ['waiting'] }).tasks.filter(({ task }) => task.needs.some((n) => ['failed', 'canceled'].includes(taskRow(ctx.store, n)?.state)));
}
