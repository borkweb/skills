// watch.mjs — watchers: react to events with one of three fixed actions. Hard rules (spec, Watchers):
// argv lists only, never a shell; templates may use six fixed fields; message text and block data never reach a pane
// line or a goal; label values render only when they match a strict charset; the config file must not be writable by
// group or other; every child gets an explicit allowlisted environment, never process.env minus a denylist.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCard } from './cards.mjs';
import { fail } from './errors.mjs';
import { pause } from './events.mjs';
import { emit, eventOf, lastCursor, makeCtx, messageOf, messageRow, sweepExpired, write } from './model.mjs';
import { insertMessage } from './messages.mjs';
import { rookeryHome } from './store.mjs';
import { clean, cut, jparse, LABEL_KEY_RE, LABEL_VALUE_RENDER_RE, SEGMENT_RE } from './util.mjs';

const DESK_RUNS = fileURLToPath(new URL('../../desk/runs.mjs', import.meta.url));
export const WATCHER_CHANNEL = 'rookery/watchers';
const ID_RE = /^[a-z0-9_-]{1,48}$/;
const PANE_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
const FIELDS = new Set(['event.type', 'event.cursor', 'message.id', 'message.channel', 'message.by']);
const LEASE_DEFAULT_MS = 60_000; // the runner lease; it is renewed at a third of it (20 s)
const ACTION_TIMEOUT_MS = 60_000;
const BACKOFF_DEFAULT = [1000, 5000, 25000];

// ---- environments: explicit allowlists ------------------------------------------------------------------------

const BASE_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];
const ROOKERY_ENV = ['ROOKERY_HOME', 'AGENT_HANDOFFS_DIR', 'ROOKERY_BOARD'];
const DESK_ENV = ['BORK_RUNS_HOME', 'ORCHESTRATOR_HOME', 'ROOKERY_BRIDGE'];
// The herdr variables a herdr child may see, by name. Source: `strings` on herdr 0.9.3 shows one list that herdr itself exports
// into its panes (HERDR_SOCKET_PATH, HERDR_CLIENT_SOCKET_PATH, HERDR_SESSION, HERDR_BIN_PATH, HERDR_ENV, HERDR_WORKSPACE_ID,
// HERDR_TAB_ID, HERDR_PANE_ID), and the herdr skill documents HERDR_ENV, HERDR_PANE_ID, HERDR_TAB_ID and HERDR_WORKSPACE_ID.
// HERDR_HOME and HERDR_CONFIG_PATH move herdr's own directories. Nothing else with a HERDR_ prefix is forwarded.
const HERDR_ENV_NAMES = ['HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_CLIENT_SOCKET_PATH', 'HERDR_SESSION', 'HERDR_BIN_PATH', 'HERDR_WORKSPACE_ID', 'HERDR_TAB_ID', 'HERDR_PANE_ID', 'HERDR_HOME', 'HERDR_CONFIG_PATH'];
// Read only by the stub herdr in skills/core/desk/testkit.mjs; no real herdr reads them and they are unset outside tests.
const HERDR_STUB_NAMES = ['HERDR_STUB_LOG', 'HERDR_STUB_MODE', 'HERDR_STUB_AGENTS', 'HERDR_STUB_STATUS', 'HERDR_STUB_AGENT_MODE', 'HERDR_STUB_HELP', 'HERDR_STUB_HOOK', 'HERDR_STUB_RUNS', 'HERDR_STUB_LOCK_LOG', 'HERDR_STUB_LOCK_DIR', 'HERDR_STUB_SNAP_SRC', 'HERDR_STUB_TITLE'];
const HERDR_NAMES = [...HERDR_ENV_NAMES, ...HERDR_STUB_NAMES];

function allow(env, names) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (names.includes(k)) out[k] = v;
  return out;
}

// ---- config -----------------------------------------------------------------------------------------------------

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/g;

// The template fields a string uses, or a problem message for a field outside the allowlist.
function templateFields(text) {
  const fields = [];
  const rest = String(text).replace(TEMPLATE, (_, f) => { fields.push(f); return ''; });
  if (/\{\{|\}\}/.test(rest)) return { problem: 'a template has an unclosed {{ or }}' };
  for (const f of fields) {
    const label = /^labels\.(.+)$/.exec(f);
    if (!FIELDS.has(f) && !(label && LABEL_KEY_RE.test(label[1]))) return { problem: `template field ${JSON.stringify(cut(f, 40))} is not allowed; use event.type, event.cursor, message.id, message.channel, message.by or labels.<key>` };
  }
  return { fields };
}

// Returns { watchers, problems: [{ code, message }] }. Every problem is listed, so --check can print one line each.
export function validateConfig(file) {
  const problems = [];
  const add = (code, message) => problems.push({ code, message });
  let st;
  try { st = statSync(file); } catch (e) { add('invalid_watcher', `cannot read ${file}: ${e.code ?? e.message}`); return { watchers: [], problems }; }
  if (st.mode & 0o022) add('insecure_config', `${file} is writable by group or other (mode ${(st.mode & 0o777).toString(8)})`);
  const doc = jparse((() => { try { return readFileSync(file, 'utf8'); } catch { return ''; } })(), undefined);
  if (!doc || !Array.isArray(doc.watchers)) { add('invalid_watcher', 'the config is not {"watchers": [...]}'); return { watchers: [], problems }; }
  if (doc.watchers.length > 32) add('invalid_watcher', `${doc.watchers.length} watchers; at most 32`);
  const seen = new Set();
  for (const w of doc.watchers.slice(0, 32)) {
    const id = typeof w?.id === 'string' ? w.id : '';
    const at = `watcher ${JSON.stringify(cut(id, 48))}`;
    if (!ID_RE.test(id)) add('invalid_watcher', `${at}: the id must match ^[a-z0-9_-]{1,48}$`);
    if (seen.has(id)) add('invalid_watcher', `${at}: the id is used twice`);
    seen.add(id);
    const tail = typeof w.tail === 'string' ? w.tail.replace(/\/$/, '') : '';
    if (!tail || !tail.split('/').every((p) => SEGMENT_RE.test(p))) add('invalid_watcher', `${at}: tail must be a channel or a subtree such as ci/`);
    if (w.types !== undefined && !(Array.isArray(w.types) && w.types.every((t) => typeof t === 'string'))) add('invalid_watcher', `${at}: types must be a list of event types`);
    for (const [k, v] of Object.entries(w.label ?? {})) if (!LABEL_KEY_RE.test(k) || typeof v !== 'string') add('invalid_watcher', `${at}: label ${JSON.stringify(cut(k, 40))} is not a valid key=value`);
    const a = w.action;
    if (!a || typeof a !== 'object') { add('invalid_watcher', `${at}: an action is required`); continue; }
    if (a.type === 'herdr') {
      if (typeof a.pane !== 'string' || !PANE_RE.test(a.pane)) add('invalid_watcher', `${at}: pane must match ^[A-Za-z0-9][A-Za-z0-9:._-]*$`);
      const t = templateFields(a.text ?? '');
      if (typeof a.text !== 'string' || !a.text) add('invalid_watcher', `${at}: text is required`); else if (t.problem) add('invalid_watcher', `${at}: ${t.problem}`);
    } else if (a.type === 'desk-start') {
      if (typeof a.repo !== 'string' || !a.repo.startsWith('/')) add('invalid_watcher', `${at}: repo must be an absolute path`);
      const t = templateFields(a.goal ?? '');
      if (typeof a.goal !== 'string' || !a.goal) add('invalid_watcher', `${at}: goal is required`); else if (t.problem) add('invalid_watcher', `${at}: ${t.problem}`);
    } else if (a.type === 'exec') {
      if (!Array.isArray(a.argv) || !a.argv.length || !a.argv.every((x) => typeof x === 'string')) add('invalid_watcher', `${at}: argv must be a non-empty list of strings`);
      else if (a.argv.some((x) => /\{\{|\}\}/.test(x))) add('invalid_watcher', `${at}: argv is fixed text; a template is not allowed in it`);
    } else add('invalid_watcher', `${at}: unknown action type ${JSON.stringify(cut(String(a.type), 30))}; use herdr, desk-start or exec`);
  }
  return { watchers: problems.length ? [] : doc.watchers, problems };
}

export function loadConfig(file) {
  const { watchers, problems } = validateConfig(file);
  if (problems.length) fail(problems[0].code, problems[0].message, 'run rookery watch --check');
  return watchers;
}

// ---- rendering ---------------------------------------------------------------------------------------------------

// Render a template for an event. Only ids, channel, actor and charset-checked label values can appear.
export function render(template, event, labels, warn) {
  const text = String(template).replace(TEMPLATE, (_, f) => {
    if (f === 'event.type') return event.type;
    if (f === 'event.cursor') return String(event.cursor);
    if (f === 'message.id') return event.message?.id ?? '-';
    if (f === 'message.channel') return event.message?.channel ?? '-';
    if (f === 'message.by') return event.message?.by ?? '-';
    const key = f.slice('labels.'.length);
    const v = labels[key];
    if (typeof v === 'string' && LABEL_VALUE_RENDER_RE.test(v)) return v;
    warn(`label ${key} of ${event.message?.id ?? 'the event'} is ${v === undefined ? 'missing' : 'not renderable'}; rendered as -`);
    return '-';
  });
  return cut(clean(text), 300);
}

// ---- actions -------------------------------------------------------------------------------------------------------

// The error code of a JSON error body, 'error' when it has none, null when the text holds no error.
const errorOf = (text) => { try { const e = JSON.parse(text || 'null')?.error; return e ? String(e.code ?? 'error') : null; } catch { return null; } };

// Failure shapes copied from nudge() in skills/core/desk/runs.mjs, lines 217 to 229 at 468fd00. Returns why, or null.
function herdrFailure(r) {
  const bodyError = errorOf(r.stdout) ?? errorOf(r.stderr);
  if (r.error) return r.error.code || 'spawn failed';
  if (r.status !== 0) return bodyError ?? `exit ${r.status}`;
  if (/agent_blocked/.test(`${r.stdout}${r.stderr}`)) return 'agent_blocked';
  return bodyError;
}

function spawnOpts(env, extra = {}) {
  return { encoding: 'utf8', timeout: ACTION_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'], ...extra, env };
}

// Run argv with no shell and without blocking the event loop, so one slow action holds up only its own watcher and the
// runner lease keeps renewing. Resolves with the shape spawnSync gave: { status, stdout, stderr, error? }.
const MAX_ACTION_OUTPUT = 1024 * 1024;
const live = new Set(); // the action children that are running now, so a signal to watch can stop them (N10)

// SIGTERM every running action, give them up to `ms` to exit, then SIGKILL what is left.
async function stopActions(ms) {
  for (const c of live) c.kill('SIGTERM');
  const until = Date.now() + ms;
  while (live.size && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  for (const c of live) c.kill('SIGKILL');
}
function runAsync(cmd, args, { env, input = '', timeout = ACTION_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timer = null;
    let settled = false;
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); if (child) live.delete(child); resolve({ stdout, stderr, ...r }); };
    let child;
    try { child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (error) { finish({ status: null, error }); return; }
    live.add(child);
    const keep = (cur, d) => (cur.length < MAX_ACTION_OUTPUT ? cur + d : cur);
    child.stdout?.on('data', (d) => { stdout = keep(stdout, d); });
    child.stderr?.on('data', (d) => { stderr = keep(stderr, d); });
    child.on('error', (error) => finish({ status: null, error }));
    child.on('close', (status) => finish({ status }));
    timer = setTimeout(() => { child.kill('SIGKILL'); finish({ status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }); }, timeout);
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

// Run one action once. Returns why it failed, or null.
async function attempt(w, event, labels, env, warn) {
  const a = w.action;
  if (a.type === 'herdr') {
    const line = render(a.text, event, labels, warn);
    return herdrFailure(await runAsync('herdr', ['agent', 'prompt', a.pane, line], { env: allow(env, [...BASE_ENV, ...HERDR_NAMES]) }));
  }
  if (a.type === 'desk-start') {
    const goal = render(a.goal, event, labels, warn);
    const r = await runAsync(process.execPath, [DESK_RUNS, 'start', '--repo', a.repo, '--goal', goal], { env: allow(env, [...BASE_ENV, ...ROOKERY_ENV, ...DESK_ENV, ...HERDR_NAMES]) });
    return r.error ? (r.error.code || 'spawn failed') : r.status !== 0 ? `exit ${r.status}` : null;
  }
  const child = { ...allow(env, [...BASE_ENV, ...ROOKERY_ENV]), ROOKERY_EVENT_CURSOR: String(event.cursor), ROOKERY_EVENT_TYPE: event.type, ROOKERY_MESSAGE_ID: event.message?.id ?? '', ROOKERY_PROFILE: `watcher:${w.id}` };
  const r = await runAsync(a.argv[0], a.argv.slice(1), { env: child, input: JSON.stringify(event) });
  return r.error ? (r.error.code || 'spawn failed') : r.status !== 0 ? `exit ${r.status}` : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function backoffs(env) {
  const raw = env.ROOKERY_WATCH_BACKOFF_MS;
  if (raw === undefined || raw === '') return BACKOFF_DEFAULT;
  const list = raw.split(',').map((x) => Number(x.trim()));
  return list.length === 3 && list.every((n) => Number.isFinite(n) && n >= 0) ? list : BACKOFF_DEFAULT;
}

// ---- matching ----------------------------------------------------------------------------------------------------------

function matches(ctx, w, e) {
  if (!e.message || e.actor === `watcher:${w.id}`) return false;
  if (!(w.types ?? ['message.posted']).includes(e.type)) return false;
  const sub = w.tail.endsWith('/');
  const base = sub ? w.tail.slice(0, -1) : w.tail;
  const ch = e.message.channel;
  if (!(sub ? ch === base || ch.startsWith(`${base}/`) : ch === base)) return false;
  const want = Object.entries(w.label ?? {});
  if (want.length) {
    const root = messageRow(ctx.store, e.message.re ?? e.message.id);
    const rootLabels = root ? jparse(root.labels, {}) : {};
    if (!want.every(([k, v]) => e.message.labels[k] === v || rootLabels[k] === v)) return false;
  }
  return true;
}

// ---- failures ----------------------------------------------------------------------------------------------------------

function recordFailure(ctx, w, event, why) {
  write(ctx, () => {
    const state = ctx.store.get('SELECT failure_card FROM watchers WHERE id = ?', w.id);
    const open = state?.failure_card ? messageRow(ctx.store, state.failure_card) : null;
    const isOpen = open && !open.deleted && jparse(open.labels, {})['rookery.inbox'] === 'open';
    const summary = `Action ${w.action.type} failed after 4 attempts on event ${event.cursor} (${event.type}): ${cut(clean(why), 40)}`;
    let card;
    if (isOpen) {
      insertMessage(ctx, { channel: WATCHER_CHANNEL, text: `Failed again. ${summary}`, re: open.id });
      card = messageRow(ctx.store, open.id);
    } else {
      const made = writeCard(ctx, {
        channel: WATCHER_CHANNEL, status: 'failed', asked: `Run watcher ${w.id}`, did: summary, kind: 'info',
        question: `Watcher ${w.id} could not run its ${w.action.type} action on event ${event.cursor}. Check the action, then resolve this item.`,
        labels: { watcher: w.id }, idem: null,
      });
      card = messageRow(ctx.store, made.message.id);
      ctx.store.run('UPDATE watchers SET failure_card = ? WHERE id = ?', card.id, w.id);
    }
    emit(ctx, 'watcher.failed', { row: card, payload: { watcher: w.id, event: event.cursor, type: event.type, why: cut(clean(why), 40) } });
  });
}

// ---- the runner --------------------------------------------------------------------------------------------------------

// ROOKERY_WATCH_LEASE_MS is a test hook: it shortens the runner lease (300 to 60000 ms, default 60000) so a test need not wait a
// minute. The lease is renewed at a third of its length without waiting on the store, so a short one does not lapse on a busy lock.
function leaseMs(env) {
  const n = Number(env.ROOKERY_WATCH_LEASE_MS);
  return env.ROOKERY_WATCH_LEASE_MS !== undefined && Number.isInteger(n) && n >= 300 && n <= LEASE_DEFAULT_MS ? n : LEASE_DEFAULT_MS;
}

function takeLease(ctx, holder, ms) {
  const until = ctx.now() + ms;
  ctx.store.tx(() => {
    const row = ctx.store.get("SELECT holder, until FROM runner WHERE name = 'watch'");
    if (row && row.until > ctx.now() && row.holder !== holder) fail('watcher_running', 'another rookery watch holds this board', `stop it, or wait ${+(ms / 1000).toFixed(1)} s after it was killed`);
    ctx.store.run("INSERT INTO runner (name, holder, until) VALUES ('watch', ?, ?) ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, until = excluded.until", holder, until);
  });
  return until;
}
// Returns the new until, 'busy' when the store was locked (tryTx skipped it), or 'lost' when another watch holds the row.
function renewLease(ctx, holder, ms) {
  let changed = 0;
  const until = ctx.now() + ms;
  if (!ctx.store.tryTx(() => { changed = Number(ctx.store.run("UPDATE runner SET until = ? WHERE name = 'watch' AND holder = ?", until, holder).changes); })) return 'busy';
  return changed ? until : 'lost';
}
const leaseHeld = (ctx, holder) => ctx.store.get("SELECT holder FROM runner WHERE name = 'watch'")?.holder === holder;
const dropLease = (ctx, holder) => { try { ctx.store.tx(() => { ctx.store.run("DELETE FROM runner WHERE name = 'watch' AND holder = ?", holder); }); } catch { /* the lease lapses on its own */ } };

async function runWatcher(base, w, { once, fromStart, endCursor, warn, stop, held }) {
  const ctx = makeCtx({ store: base.store, env: base.env, actor: `watcher:${w.id}` });
  const delays = backoffs(base.env);
  let state = ctx.store.get('SELECT cursor FROM watchers WHERE id = ?', w.id);
  if (!state) {
    const start = fromStart ? 0 : lastCursor(ctx.store);
    ctx.store.tx(() => { ctx.store.run('INSERT INTO watchers (id, cursor) VALUES (?, ?)', w.id, start); });
    state = { cursor: start };
  }
  let cursor = Number(state.cursor);
  const setCursor = (c) => { cursor = c; ctx.store.tx(() => { ctx.store.run('UPDATE watchers SET cursor = ? WHERE id = ?', c, w.id); }); };
  while (!stop.now) {
    sweepExpired(ctx);
    const rows = ctx.store.all('SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT 100', cursor);
    for (const r of rows) {
      if (once && Number(r.cursor) > endCursor) return;
      const e = eventOf(r);
      if (matches(ctx, w, e)) {
        if (!held()) return; // another watch took the lease between renewals: it delivers this event, not us
        const labels = messageOf(ctx, messageRow(ctx.store, e.message.id)).labels;
        let why = await attempt(w, e, labels, base.env, warn);
        for (let i = 0; why && !stop.now && i < delays.length; i++) { await sleep(delays[i]); if (stop.now) break; why = await attempt(w, e, labels, base.env, warn); }
        if (stop.now) return; // a signal ended the action: leave the cursor so the next watch delivers this event
        if (why) recordFailure(ctx, w, e, why);
      }
      setCursor(Number(r.cursor));
    }
    if (once && (!rows.length || cursor >= endCursor)) return;
    if (!rows.length) await pause(ctx);
  }
}

// --check: validate, render each template against a sample event, and ask herdr about each pane. Writes nothing.
function check(c, file) {
  const { watchers, problems } = validateConfig(file);
  const lines = problems.map((p) => `rookery watch --check: ${p.code}: ${p.message}`);
  const sample = { type: 'message.posted', cursor: 1, message: { id: 'msg_sample', channel: 'sample/channel', by: 'sample', labels: {} } };
  const labelsOf = (text) => Object.fromEntries([...String(text).matchAll(/labels\.([^\s}]+)/g)].map(([, k]) => [k, 'sample']));
  for (const w of problems.length ? [] : watchers) {
    const a = w.action;
    if (a.type !== 'exec') render(a.type === 'herdr' ? a.text : a.goal, sample, labelsOf(a.type === 'herdr' ? a.text : a.goal), () => {});
    if (a.type === 'herdr') {
      const r = spawnSync('herdr', ['agent', 'get', a.pane], spawnOpts(allow(c.env, [...BASE_ENV, ...HERDR_NAMES]), { input: '' }));
      const why = r.error ? (r.error.code || 'spawn failed') : r.status !== 0 ? (errorOf(r.stdout) ?? errorOf(r.stderr) ?? `exit ${r.status}`) : errorOf(r.stdout);
      if (why) lines.push(`rookery watch --check: watcher ${w.id}: herdr agent get ${a.pane} failed (${cut(clean(why), 40)})`);
    }
  }
  if (!lines.length) { process.stdout.write(`ok: ${watchers.length} watcher${watchers.length === 1 ? '' : 's'}\n`); return { exit: 0 }; }
  process.stdout.write(`${lines.join('\n')}\n`);
  return { exit: 1, problems: lines.length };
}

export async function runWatch(c) {
  const file = c.o.config ?? join(rookeryHome(c.env), 'watchers.json');
  if (c.o.check) return check(c, file);
  const watchers = loadConfig(file);
  const ctx = c.ctx;
  const holder = randomBytes(8).toString('hex');
  const lease = leaseMs(c.env);
  let until = takeLease(ctx, holder, lease);
  const stop = { now: false };
  const quit = (code, line) => async () => {
    if (stop.now) return;
    stop.now = true;
    clearInterval(renew);
    // Synchronous, as process.exit follows and a piped stderr write could be lost; a failed write must not skip the cleanup.
    if (line) try { writeSync(2, `${line}\n`); } catch { /* stderr is gone; the exit code still says it */ }
    await stopActions(2000);
    dropLease(ctx, holder);
    process.exit(code);
  };
  // A lost lease means another watch may already deliver the same events: stop the actions as a signal does and exit 1.
  const message = 'another rookery watch took the runner lease, or it lapsed before a renewal; this watch stopped';
  const lost = quit(1, c.json ? JSON.stringify({ reason: 'watcher_running', message, hint: null, next: [] }) : `rookery: watcher_running: ${message}`);
  const held = () => { if (stop.now) return false; if (leaseHeld(ctx, holder)) return true; lost(); return false; };
  const renew = setInterval(() => {
    let r = 'busy';
    try { r = renewLease(ctx, holder, lease); } catch { /* counted as busy: retried on the next tick */ }
    if (typeof r === 'number') until = r;
    else if (r === 'lost' || ctx.now() >= until) lost(); // a skipped renewal is a loss only once the lease has run out
  }, Math.floor(lease / 3));
  process.on('SIGINT', quit(130));
  process.on('SIGTERM', quit(143));
  const warn = (m) => process.stderr.write(`rookery watch: ${clean(m)}\n`);
  try {
    const endCursor = lastCursor(ctx.store);
    await Promise.all(watchers.map((w) => runWatcher(ctx, w, { once: !!c.o.once, fromStart: !!c.o['from-start'], endCursor, warn, stop, held })));
  } finally {
    clearInterval(renew);
    dropLease(ctx, holder);
  }
  return { exit: 0 };
}

