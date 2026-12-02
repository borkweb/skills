// inbox.mjs — what waits on the user: inbox, resolve and brief. Reads never write.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './errors.mjs';
import { applyLabels, messageOf, needMessage, taskRow, write } from './model.mjs';
import { insertMessage } from './messages.mjs';
import { runsHome } from './store.mjs';
import { listTasks, stuckTasks, unblockTask } from './tasks.mjs';
import { checkText, cut, shq } from './util.mjs';

const CLI = fileURLToPath(new URL('../rookery.mjs', import.meta.url));
const RUNS_CLI = fileURLToPath(new URL('../../desk/runs.mjs', import.meta.url));
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const WATCHER_CHANNEL = 'rookery/watchers';

// `rookery` when it resolves on PATH, else node plus the absolute path of rookery.mjs.
export function cliPrefix(env) {
  for (const d of (env.PATH ?? '').split(delimiter)) if (d && existsSync(join(d, 'rookery'))) return 'rookery';
  return `node ${shq(CLI)}`;
}

const handoffBlock = (m) => m.blocks.find((b) => b.schema === 'rookery-handoff')?.data ?? null;

export const ageOf = (iso_, now) => {
  const s = Math.max(0, Math.floor((now - Date.parse(iso_)) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

// R8: a bridged item is closed when its question in run.json is no longer open (or, for a blocked card, the run is
// no longer blocked). A missing, unreadable or malformed run.json leaves it open.
function bridgedClosed(env, m) {
  const run = m.labels.run;
  if (typeof run !== 'string' || !RUN_ID.test(run) || run.includes('..')) return false;
  let rec;
  try { rec = JSON.parse(readFileSync(join(runsHome(env), run, 'run.json'), 'utf8')); } catch { return false; }
  if (!rec || typeof rec !== 'object') return false;
  if (m.labels.q) {
    const q = Array.isArray(rec.questions) ? rec.questions.find((x) => x?.id === m.labels.q) : null;
    return !!q && q.status !== 'open';
  }
  if (m.labels['rookery.status'] === 'blocked') return typeof rec.state === 'string' && rec.state !== 'blocked';
  return false;
}

// `run` and `q` are ordinary labels, so any writer could set them. A command is printed only when both are well formed
// (RUN_ID is the grammar of runs.mjs ID_RE, desk/runs.mjs line 21; q is Q<n> as `ask` numbers questions) and both are quoted.
const Q_ID = /^Q\d+$/;
const shArg = (v) => (/^[A-Za-z0-9._-]+$/.test(v) ? v : shq(v)); // a word the shell reads literally stays bare
const answerCommand = (ctx, m) => {
  if (m.labels['rookery.source'] === 'runs' && m.labels.run) {
    const run = m.labels.run;
    const q = m.labels.q;
    if (typeof run !== 'string' || !RUN_ID.test(run) || run.includes('..') || (q !== undefined && !(typeof q === 'string' && Q_ID.test(q)))) {
      return `no command: the run label on this card is not a valid run id; read it with ${cliPrefix(ctx.env)} read ${m.id}`;
    }
    return q
      ? `node ${shq(RUNS_CLI)} answer ${shArg(run)} ${shArg(q)} --answer "<text>" --by user`
      : `node ${shq(RUNS_CLI)} tell ${shArg(run)} --message "<text>"`;
  }
  return `${cliPrefix(ctx.env)} resolve ${m.id} --answer "<text>"`;
};

function item(ctx, board, type, m, extra) {
  return { id: m.id, type, board, channel: m.channel, by: m.by, createdAt: m.createdAt, age: ageOf(m.createdAt, ctx.now()), question: '', options: [], recommendation: null, answer: answerCommand(ctx, m), ...extra };
}

// Items from one store. `repo` filters by the repo label when given.
export function inboxOf(ctx, board, { repo } = {}) {
  const items = [];
  const cards = ctx.store.all(`SELECT * FROM messages WHERE deleted = 0 AND json_extract(labels, '$."rookery.inbox"') = 'open' ORDER BY seq`);
  for (const r of cards) {
    const m = messageOf(ctx, r);
    if (repo && m.labels.repo !== repo) continue;
    if (m.labels['rookery.source'] === 'runs' && bridgedClosed(ctx.env, m)) continue;
    const d = handoffBlock(m);
    items.push(item(ctx, board, m.channel === WATCHER_CHANNEL ? 'watcher' : 'card', m, { question: d?.ask?.question ?? m.text, options: d?.ask?.options ?? [], recommendation: d?.ask?.recommendation ?? null }));
  }
  for (const r of ctx.store.all("SELECT m.* FROM tasks t JOIN messages m ON m.id = t.id WHERE t.state = 'blocked' AND t.block_kind = 'person' ORDER BY m.seq")) {
    const m = messageOf(ctx, r);
    if (repo && m.labels.repo !== repo) continue;
    const t = taskRow(ctx.store, r.id);
    items.push(item(ctx, board, 'task', m, { question: t.reason ?? m.text, by: t.claim_by ?? t.owner }));
  }
  for (const { message: m, task } of stuckTasks(ctx)) {
    if (repo && m.labels.repo !== repo) continue;
    const p = cliPrefix(ctx.env);
    const bad = task.needs.filter((n) => ['failed', 'canceled'].includes(taskRow(ctx.store, n)?.state));
    const fix = [`${p} tasks needs ${m.id} --none`, `${p} tasks cancel ${m.id} "<reason>"`];
    items.push(item(ctx, board, 'stuck', m, { question: `waits on ${bad.join(', ')}, which failed or was canceled`, answer: fix[0], fix }));
  }
  return items;
}

// The selected board, plus `general` when the selected one is a different board (G7), oldest first.
export async function inboxAll(ctx, opts, openGeneral) {
  const own = inboxOf(ctx, ctx.store.board, opts);
  let extra = [];
  if (ctx.store.board !== 'general') {
    const g = await openGeneral();
    if (g) {
      try { extra = inboxOf({ ...ctx, store: g }, 'general', opts); } finally { g.close(); }
    }
  }
  return [...own, ...extra].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// ---- resolve -----------------------------------------------------------------------------------------------

export function resolveItem(ctx, id, { answer, dismiss = false, note } = {}) {
  if (ctx.actor !== 'user' && !ctx.explicit) fail('as_required', `${ctx.actor} cannot resolve an item without saying so`, "pass --as user when you relay the user's words, unchanged");
  const text = dismiss ? `Dismissed: ${checkText(note ?? 'no reason given')}` : checkText(answer, { required: true });
  return write(ctx, () => {
    const row = needMessage(ctx, id);
    if (row.deleted) fail('message_deleted', `${id} is deleted`);
    const m = messageOf(ctx, row);
    if (m.labels['rookery.source'] === 'runs') {
      fail('bridged_card', `${id} mirrors a desk run; answer it in the run`, answerCommand(ctx, m));
    }
    const t = taskRow(ctx.store, id);
    const isTask = t && t.state === 'blocked' && t.block_kind === 'person';
    if (!isTask && m.labels['rookery.inbox'] !== 'open') fail('invalid_card', `${id} is not waiting on anyone`, 'rookery inbox lists what waits on you');
    if (isTask) unblockTask(ctx, id);
    const reply = insertMessage(ctx, { channel: m.channel, text, re: m.re ?? id, replyTo: m.re ? id : null });
    if (!isTask) {
      const choice = handoffBlock(m)?.ask?.options?.find((o) => o.label === text)?.label;
      applyLabels(ctx, id, { 'rookery.inbox': 'done', ...(choice ? { 'rookery.choice': choice } : {}) }, [], { event: true });
    }
    return { message: messageOf(ctx, reply), item: id, cursor: ctx.cursor };
  });
}

// ---- brief -------------------------------------------------------------------------------------------------

function pathWarning(env) {
  for (const d of (env.PATH ?? '').split(delimiter)) {
    const p = d && join(d, 'rookery');
    if (p && existsSync(p)) {
      try { if (realpathSync(p) !== realpathSync(CLI)) return `the rookery on PATH links to ${realpathSync(p)}, not to this ${CLI}; run rookery link`; } catch { /* a broken link is the user's to see */ }
      return null;
    }
  }
  return null;
}

export async function briefOf(ctx, { slug, openGeneral }) {
  const inbox = await inboxAll(ctx, slug ? { repo: slug } : {}, openGeneral);
  const tasksAll = slug ? listTasks(ctx, { repo: slug }).tasks : [];
  const stuckIds = new Set(stuckTasks(ctx).map((s) => s.message.id));
  const tasks = tasksAll.filter(({ message: m, task }) => ['claimed', 'blocked', 'ready'].includes(task.state) || stuckIds.has(m.id))
    .map(({ message: m, task }) => ({ id: m.id, channel: m.channel, state: stuckIds.has(m.id) ? 'stuck' : task.state, text: cut(m.text.split('\n')[0], 100), by: task.claim?.by ?? task.owner }));
  const cardRows = ctx.store.all(`SELECT * FROM messages WHERE deleted = 0 AND json_extract(labels, '$."rookery.card"') = 'handoff' ORDER BY seq DESC`);
  const cards = [];
  for (const r of cardRows) {
    const m = messageOf(ctx, r);
    if (!slug || m.labels.repo !== slug) continue;
    const d = handoffBlock(m);
    cards.push({ id: m.id, channel: m.channel, status: d?.status ?? m.labels['rookery.status'], next: d?.next ?? null, proofKinds: [...new Set((d?.proof ?? []).map((p) => p.kind))], createdAt: m.createdAt });
    if (cards.length >= 5) break;
  }
  const watcherFailures = Number(ctx.store.get(`SELECT COUNT(*) AS n FROM messages WHERE deleted = 0 AND channel = ? AND json_extract(labels, '$."rookery.inbox"') = 'open'`, WATCHER_CHANNEL).n);
  const warnings = [];
  if (ctx.env.ROOKERY_NOW) warnings.push(`ROOKERY_NOW is set to ${ctx.env.ROOKERY_NOW}; rookery time is frozen`);
  const pw = pathWarning(ctx.env);
  if (pw) warnings.push(pw);
  return { actor: { name: ctx.actor, step: ctx.step }, board: ctx.store.board, repo: slug ?? null, inbox, tasks, cards, watcherFailures, warnings };
}

// The human text: under 60 lines whatever the store holds.
export function briefText(b) {
  const L = [`actor ${b.actor.name} (${b.actor.step}), board ${b.board}, repo ${b.repo ?? '(none: pass --repo <path>)'}`];
  for (const w of b.warnings) L.push(`warning: ${w}`);
  L.push(b.inbox.length ? `${b.inbox.length} waiting on you` : 'nothing waiting on you');
  b.inbox.slice(0, 8).forEach((i, n) => {
    L.push(`[${n + 1}] ${i.type} ${i.id} ${i.channel}  ${i.age}  by ${i.by}`, `    ${cut(i.question.split('\n')[0], 120)}`, `    answer: ${i.answer}`);
  });
  if (b.inbox.length > 8) L.push(`... ${b.inbox.length - 8} more: rookery inbox`);
  if (b.tasks.length) L.push(`tasks (${b.tasks.length})`);
  b.tasks.slice(0, 8).forEach((t) => L.push(`  ${t.state} ${t.id} ${t.channel} by ${t.by}: ${t.text}`));
  if (b.tasks.length > 8) L.push(`  ... ${b.tasks.length - 8} more: rookery tasks`);
  if (b.cards.length) L.push('latest cards');
  b.cards.forEach((c) => L.push(`  ${c.status} ${c.id}${c.proofKinds.length ? ` proof: ${c.proofKinds.join(',')}` : ''}${c.next ? ` next: ${cut(c.next.split('\n')[0], 80)}` : ''}`));
  if (b.watcherFailures) L.push(`${b.watcherFailures} open watcher failure${b.watcherFailures === 1 ? '' : 's'}`);
  return L.slice(0, 58).join('\n');
}

