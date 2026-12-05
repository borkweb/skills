// waystone-bridge.mjs — mirrors run events into waystone (https://github.com/borkweb/waystone) through its public CLI.
//
// runs.mjs stays the source of truth. It calls mirror() only after its own command succeeded, inside a try/catch, and
// prints `waystone bridge: <message>` once when this throws. Nothing here writes to stdout, changes the exit code or
// touches run.json. Node builtins only; no waystone file is imported.
//
// Finding waystone: WAYSTONE_BIN (an absolute path to an executable file) when it is set, with no PATH fallback; else the
// first executable file named `waystone` in an absolute PATH directory. Not found: nothing happens and nothing prints.
// WAYSTONE_READONLY set (any value but empty or 0) also skips the mirror silently: that process only reads.
// Before the first call, `waystone version --json` must report integration major 1, else one stderr line and no call.
//
// Every call: spawnSync with no shell, cwd = the run dir, `--name general --json`, and an env
// of PATH, HOME, TMPDIR, LANG, LC_ALL and WAYSTONE_HOME only (never WAYSTONE_PROFILE, WAYSTONE_READONLY, WAYSTONE_BOARD or an
// agent marker). The writer is source:bork-desk. The first failure stops the command's remaining calls.
// One 3 s limit covers every call of one command, the version check included: each spawn gets the time left (SIGKILL
// when it runs out), and a command whose time runs out between calls stops with one line.
//
// Mapping (channel runs/<run slug>; asked = the run goal; Q = a question's ref <run id>:Q<n>; R = the run's ref <run id>:run).
// Every card also gets --run-id <run id> and --label run=<run id>, so other tools can join cards to the run.
// The run card R always shows the run's current state: in-progress while it runs or waits on the user, else blocked,
// done or failed. init, start and resume write R; init and resume also label it harness=<claude|codex>
// and session=<harness>:<first 8 of the session id> from the caller's CLAUDE_CODE_SESSION_ID, CODEX_SESSION_ID or ANTIGRAVITY_CONVERSATION_ID.
//   init, start, resume          card R for the current state; resume and sync also write a card for each open question
//   sync (runs.mjs mirror)       card R for the current state, then a card for each open question (a done or failed
//                                run's open questions are closed instead: they are moot)
//   ask Q<n>                     card Q --status needs-decision --did "Asked Q<n>" --question --options --recommendation [--repo]
//   answer Q<n>                  card close Q --answer <answer>
//   withdraw Q<n>                card close Q --note "Withdrawn: <note | withdrew Q<n>>"
//   set that signals blocked     card R --status blocked --did <summary | "run blocked"> --question <summary | "Run <id> is blocked."> [--next] [--repo]
//   leaves blocked, not finished card close R --note "running again" (or "now needs-me" after an ask); from set, ask, tell, reopen, resume
//   set that signals done        card R --status done --did <summary | "run done"> --proof-file <run dir>/notes.md, else run.json [--next] [--repo]
//   set that signals failed      card R --status failed --did <summary | "run failed"> [--next] [--repo]
//   done or failed, then         card close Q --note "Run <state>" for each question still open
//   ask, answer, withdraw        then card R --status in-progress while the run runs or waits ("Waiting on you: Q<n>, ...")
//   set, tell, reopen            then card R --status in-progress when the state changed to running or needs-me
//   anything else                no call, no spawn
// --next is the run's delivery line. A close that finds no card (message_not_found) is fine: the item was written while
// waystone was absent or the bridge was off. A ref longer than waystone's 128 characters keeps the first part of the id
// and adds a hash of the whole id.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export const SOURCE = 'bork-desk';
const TIMEOUT_MS = 3000;
const ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'WAYSTONE_HOME'];
const MAX_REF = 128;
const MAX_TEXT = 10_000;

// The run id as one channel segment: lower case, each disallowed character becomes -, at most 64 characters,
// starting and ending on a letter or digit.
export const runSlug = (id) => String(id).toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64).replace(/[^a-z0-9]+$/, '') || 'run';

// <run id>:<part>, or for a long id its head, a dot and a hash of the whole id, so the ref stays unique and within 128.
export function refOf(id, part) {
  const ref = `${id}:${part}`;
  if (ref.length <= MAX_REF) return ref;
  const hash = createHash('sha256').update(String(id)).digest('hex').slice(0, 16);
  return `${String(id).slice(0, MAX_REF - part.length - hash.length - 2)}.${hash}:${part}`;
}

const isExe = (p) => {
  try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; }
};

// The waystone executable, or null. No spawn.
export function findWaystone(env) {
  if (env.WAYSTONE_BIN !== undefined && env.WAYSTONE_BIN !== '') return isAbsolute(env.WAYSTONE_BIN) && isExe(env.WAYSTONE_BIN) ? env.WAYSTONE_BIN : null;
  for (const d of String(env.PATH ?? '').split(delimiter)) {
    if (!d || !isAbsolute(d)) continue;
    const p = join(d, 'waystone');
    if (isExe(p)) return p;
  }
  return null;
}

export const readOnly = (env) => env.WAYSTONE_READONLY !== undefined && env.WAYSTONE_READONLY !== '' && env.WAYSTONE_READONLY !== '0';
const clip = (s, n) => String(s ?? '').slice(0, n);
const asked = (rec) => clip(String(rec.goal ?? '').trim() || `run ${rec.id}`, 2000);
const LIVE = new Set(['running', 'needs-me']);
// Commands that write the run card whatever changed; init and resume also say which session holds the run.
const FULL = new Set(['init', 'start', 'resume', 'sync']);
const BINDS = new Set(['init', 'resume']);
const STALE_MS = 24 * 3600 * 1000;

// The harness and session of the process that holds the run, from its native session variable, or null.
export function sessionOf(env = {}) {
  const id = (k) => String(env[k] ?? '').trim().replace(/[^A-Za-z0-9-]/g, '');
  const claude = id('CLAUDE_CODE_SESSION_ID');
  if (claude) return { harness: 'claude', session: `claude:${claude.slice(0, 8)}` };
  const codex = id('CODEX_SESSION_ID');
  if (codex) return { harness: 'codex', session: `codex:${codex.slice(0, 8)}` };
  const agy = id('ANTIGRAVITY_CONVERSATION_ID');
  if (agy) return { harness: 'agy', session: `agy:${agy.slice(0, 8)}` };
  return null;
}

// The calls one command makes, in order: { args, ignore } where ignore lists the error reasons that are fine.
export function plan(cmd, info, env = {}) {
  const { rec, dir } = info;
  if (!rec?.id) return [];
  const channel = `runs/${runSlug(rec.id)}`;
  const repo = rec.repo ? ['--repo', rec.repo] : [];
  const runLabels = ['--run-id', clip(rec.id, 256), '--label', `run=${clip(rec.id, 252)}`];
  const card = (ref, flags, labels = []) => ({ args: ['card', channel, '--source', SOURCE, '--source-ref', ref, '--asked', asked(rec), ...flags, ...repo, ...runLabels, ...labels], ignore: [] });
  const close = (ref, flag, text) => ({ args: ['card', 'close', '--source', SOURCE, '--source-ref', ref, flag, clip(text, MAX_TEXT)], ignore: ['message_not_found'] });
  const calls = [];
  const sess = BINDS.has(cmd) ? sessionOf(env) : null;
  const bind = sess ? ['--label', `harness=${sess.harness}`, '--label', `session=${sess.session}`] : [];
  const run = refOf(rec.id, 'run');
  const runMeta = [
    '--label', 'kind=run',
    ...(rec.stage ? ['--label', `stage=${clip(rec.stage, 64)}`] : []),
    ...(typeof rec.task === 'string' && /^msg_[0-9a-z]+$/.test(rec.task) ? ['--label', `parent=${rec.task}`] : []),
    ...bind,
  ];
  const questionCard = (q) => card(refOf(rec.id, q.id), [
    '--status', 'needs-decision', '--did', `Asked ${q.id}`, '--question', clip(q.question, MAX_TEXT),
    '--options', JSON.stringify(q.options ?? []), '--recommendation', q.recommendation,
  ], ['--label', 'kind=question', '--label', `parent-ref=${SOURCE}:${run}`]);
  const summary = String(rec.summary ?? '').trim();
  const next = rec.delivery ? ['--next', clip(rec.delivery, 2000)] : [];
  const did = clip(summary || `run ${rec.state}`, 4000);
  // The run card for the current state.
  const stateCard = () => {
    if (LIVE.has(rec.state)) {
      const open = (rec.questions ?? []).filter((q) => q.status === 'open').map((q) => q.id);
      const at = Date.parse(rec.updated_at ?? '');
      const idle = cmd === 'sync' && Number.isFinite(at) && Date.now() - at > STALE_MS ? ` (no activity since ${rec.updated_at})` : '';
      const text = rec.state === 'needs-me' && open.length ? `Waiting on you: ${open.join(', ')}` : 'Running';
      return card(run, ['--status', 'in-progress', '--did', `${text}${idle}`, ...next], runMeta);
    }
    if (rec.state === 'blocked') return card(run, ['--status', 'blocked', '--did', did, '--question', clip(summary || `Run ${rec.id} is blocked.`, MAX_TEXT), ...next], runMeta);
    if (rec.state === 'done') {
      const notes = join(dir, 'notes.md');
      return card(run, ['--status', 'done', '--did', did, '--proof-file', existsSync(notes) ? notes : join(dir, 'run.json'), ...next], runMeta);
    }
    if (rec.state === 'failed') return card(run, ['--status', 'failed', '--did', did, ...next], runMeta);
    return null;
  };

  if (cmd === 'stage') {
    const c = stateCard();
    return c ? [c] : [];
  }

  if (FULL.has(cmd)) {
    // A done or failed run's open questions are moot: close their cards rather than put them back in the inbox.
    const final = rec.state === 'done' || rec.state === 'failed';
    if (cmd === 'resume' || cmd === 'sync') {
      for (const q of rec.questions ?? []) if (q.status === 'open') calls.push(final ? close(refOf(rec.id, q.id), '--note', `Run ${rec.state}`) : questionCard(q));
    }
    if (cmd === 'resume' && info.from === 'blocked' && LIVE.has(rec.state)) calls.push(close(run, '--note', 'running again'));
    const c = stateCard();
    if (c) calls.push(c);
    return calls;
  }

  if (cmd === 'ask') {
    const q = rec.questions?.find((x) => x.id === info.qid);
    if (q) calls.push(questionCard(q));
  } else if (cmd === 'answer') {
    const text = String(info.answer ?? '');
    calls.push(text ? close(refOf(rec.id, info.qid), '--answer', text) : close(refOf(rec.id, info.qid), '--note', `Answered by ${info.by ?? 'user'}`));
  } else if (cmd === 'withdraw') {
    calls.push(close(refOf(rec.id, info.qid), '--note', `Withdrawn: ${info.note ?? `withdrew ${info.qid}`}`));
  }

  if (cmd === 'set' && info.signalled && ['blocked', 'done', 'failed'].includes(rec.state)) {
    calls.push(stateCard());
    if (rec.state !== 'blocked') {
      for (const q of rec.questions ?? []) if (q.status === 'open') calls.push(close(refOf(rec.id, q.id), '--note', `Run ${rec.state}`));
    }
  } else if (info.from === 'blocked' && LIVE.has(rec.state)) {
    calls.push(close(run, '--note', rec.state === 'running' ? 'running again' : `now ${rec.state}`));
  }
  const changed = info.from !== undefined && info.from !== rec.state;
  if (LIVE.has(rec.state) && (['ask', 'answer', 'withdraw'].includes(cmd) || changed)) calls.push(stateCard());
  return calls;
}

const childEnv = (env) => Object.fromEntries(ENV_KEYS.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));

const OUT_OF_TIME = (verb) => ({ reason: 'timeout', text: `waystone ${verb} timed out: the bridge's ${TIMEOUT_MS / 1000} s limit ran out` });
const START_ERRORS = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC']);

// Null when the command's time has run out before this call.
function spawnWaystone(bin, args, { env, cwd, deadline }) {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  return spawnSync(bin, args, { cwd, env: childEnv(env), encoding: 'utf8', timeout: left, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The reason and message of a failed call, from waystone's --json stderr line when it gave one.
function failure(r, verb) {
  if (r === null || r.error?.code === 'ETIMEDOUT') return OUT_OF_TIME(verb);
  if (r.error) {
    const code = r.error.code ?? r.error.message;
    return START_ERRORS.has(r.error.code) ? { reason: 'spawn', text: `waystone ${verb} could not start: ${code}` } : { reason: 'spawn', text: `waystone ${verb} failed: ${code}` };
  }
  if (r.signal && r.status === null) return { reason: 'signal', text: `waystone ${verb} was killed by ${r.signal}` };
  const last = String(r.stderr ?? '').trim().split('\n').at(-1) ?? '';
  try {
    const j = JSON.parse(last);
    if (j && typeof j.reason === 'string') return { reason: j.reason, text: `waystone ${verb}: ${j.reason}: ${j.message ?? ''}`.trim() };
  } catch { /* not JSON */ }
  return { reason: 'exit', text: `waystone ${verb} exited ${r.status}${last ? `: ${last}` : ''}` };
}

// Once per process: null when waystone is usable, else the reason it is not.
let checked;
function checkVersion(bin, opts) {
  if (checked !== undefined) return checked;
  const r = spawnWaystone(bin, ['version', '--json'], opts);
  // Out of time is this command's problem, not waystone's: the next command checks again.
  if (r === null || r.error?.code === 'ETIMEDOUT') return failure(r, 'version').text;
  if (r.error || r.status !== 0) checked = failure(r, 'version').text;
  else {
    let v = null;
    try { v = JSON.parse(r.stdout)?.integration ?? null; } catch { /* unparseable */ }
    checked = typeof v === 'string' && /^1\.\d+\.\d+/.test(v) ? null : `waystone integration ${typeof v === 'string' ? clip(v, 40) : 'unknown'} is not supported; need 1.x`;
  }
  return checked;
}

// Throws an Error whose message is the one line runs.mjs prints.
export function mirror(cmd, info, env = process.env) {
  if (!info || readOnly(env)) return;
  const calls = plan(cmd, info, env);
  if (!calls.length) return;
  const bin = findWaystone(env);
  if (!bin) return;
  const opts = { env, cwd: info.dir, deadline: Date.now() + TIMEOUT_MS };
  const bad = checkVersion(bin, opts);
  if (bad) throw new Error(bad);
  for (const { args, ignore } of calls) {
    const r = spawnWaystone(bin, [...args, '--name', 'general', '--json'], opts);
    if (r && !r.error && r.status === 0) continue;
    const f = failure(r, args[1] === 'close' ? 'card close' : 'card');
    if (ignore.includes(f.reason)) continue;
    throw new Error(f.text);
  }
}

export function mirrorSlice({ runId, dir, repo, slice, round = 1 }, env = process.env) {
  if (!runId || !slice?.id || readOnly(env) || env.WAYSTONE_BRIDGE === '0') return;
  const bin = findWaystone(env);
  if (!bin) return;
  const statusMap = { accepted: 'done', merged: 'done', rejected: 'failed', abandoned: 'failed', blocked: 'blocked' };
  const status = statusMap[slice.state] ?? 'in-progress';
  const ref = refOf(runId, `slice:${slice.id}`);
  const runRef = refOf(runId, 'run');
  const args = [
    'card', `runs/${runSlug(runId)}`, '--source', 'bork-slice', '--source-ref', ref,
    '--asked', clip(slice.title || `Slice ${slice.id}`, 2000),
    '--status', status,
    '--did', clip(slice.verdict || `Slice ${slice.id}: ${slice.state}`, 4000),
    ...(status === 'blocked' ? ['--question', clip(slice.note || `Slice ${slice.id} is blocked.`, MAX_TEXT)] : []),
    ...(status === 'done' && slice.handoff && existsSync(slice.handoff) ? ['--proof-file', slice.handoff] : status === 'done' ? ['--url', 'https://waystone.invalid/slice/done'] : []),
    ...(repo ? ['--repo', repo] : []),
    '--run-id', clip(runId, 256),
    '--label', `run=${clip(runId, 252)}`,
    '--label', 'kind=slice',
    '--label', `slice=${clip(slice.id, 128)}`,
    '--label', `round=${round}`,
    '--label', `parent-ref=${SOURCE}:${runRef}`,
    ...(slice.harness ? ['--label', `harness=${clip(slice.harness, 64)}`] : []),
    ...(slice.model ? ['--label', `model=${clip(slice.model, 128)}`] : []),
    '--name', 'general', '--json',
  ];
  const opts = { env, cwd: dir || process.cwd(), deadline: Date.now() + TIMEOUT_MS };
  if (checkVersion(bin, opts)) return;
  spawnWaystone(bin, args, opts);
}

export function mirrorReview({ runId, dir, repo, slice, round = 1, verdict = 'pass', note = '' }, env = process.env) {
  if (!runId || !slice?.id || readOnly(env) || env.WAYSTONE_BRIDGE === '0') return;
  const bin = findWaystone(env);
  if (!bin) return;
  const ref = refOf(runId, `slice:${slice.id}:r${round}`);
  const sliceRef = refOf(runId, `slice:${slice.id}`);
  const args = [
    'card', `runs/${runSlug(runId)}`, '--source', 'bork-review', '--source-ref', ref,
    '--asked', clip(`Review slice ${slice.id} (round ${round})`, 2000),
    '--status', verdict === 'reject' ? 'failed' : 'done',
    '--did', clip(note || `Review ${verdict}`, 4000),
    ...(verdict !== 'reject' ? ['--url', 'https://waystone.invalid/review/pass'] : []),
    ...(repo ? ['--repo', repo] : []),
    '--run-id', clip(runId, 256),
    '--label', `run=${clip(runId, 252)}`,
    '--label', 'kind=review',
    '--label', `slice=${clip(slice.id, 128)}`,
    '--label', `round=${round}`,
    '--label', `verdict=${verdict}`,
    '--label', `parent-ref=bork-slice:${sliceRef}`,
    ...(slice.harness ? ['--label', `harness=${clip(slice.harness, 64)}`] : []),
    ...(slice.model ? ['--label', `model=${clip(slice.model, 128)}`] : []),
    '--name', 'general', '--json',
  ];
  const opts = { env, cwd: dir || process.cwd(), deadline: Date.now() + TIMEOUT_MS };
  if (checkVersion(bin, opts)) return;
  spawnWaystone(bin, args, opts);
}
