// rookery-bridge.mjs — mirrors run events into rookery (https://github.com/borkweb/rookery) through its public CLI.
//
// runs.mjs stays the source of truth. It calls mirror() only after its own command succeeded, inside a try/catch, and
// prints `rookery bridge: <message>` once when this throws. Nothing here writes to stdout, changes the exit code or
// touches run.json. Node builtins only; no rookery file is imported.
//
// Finding rookery: ROOKERY_BIN (an absolute path to an executable file) when it is set, with no PATH fallback; else the
// first executable file named `rookery` in an absolute PATH directory. Not found: nothing happens and nothing prints.
// ROOKERY_READONLY set (any value but empty or 0) also skips the mirror silently: that process only reads.
// Before the first call, `rookery version --json` must report integration major 1, else one stderr line and no call.
//
// Every call: spawnSync with no shell, cwd = the run dir, `--name general --json`, and an env
// of PATH, HOME, TMPDIR, LANG, LC_ALL and ROOKERY_HOME only (never ROOKERY_PROFILE, ROOKERY_READONLY, ROOKERY_BOARD or an
// agent marker). The writer is source:bork-desk. The first failure stops the command's remaining calls.
// One 3 s limit covers every call of one command, the version check included: each spawn gets the time left (SIGKILL
// when it runs out), and a command whose time runs out between calls stops with one line.
//
// Mapping (channel runs/<run slug>; asked = the run goal; Q = a question's ref <run id>:Q<n>; R = the run's ref <run id>:run):
//   ask Q<n>                     card Q --status needs-decision --did "Asked Q<n>" --question --options --recommendation [--repo]
//   answer Q<n>                  card close Q --answer <answer>
//   withdraw Q<n>                card close Q --note "Withdrawn: <note | withdrew Q<n>>"
//   set that signals blocked     card R --status blocked --did <summary | "run blocked"> --question <summary | "Run <id> is blocked."> [--next] [--repo]
//   leaves blocked, not finished card close R --note "running again" (or "now needs-me" after an ask); from set, ask, tell, reopen, resume
//   set that signals done        card R --status done --did <summary | "run done"> --proof-file <run dir>/notes.md, else run.json [--next] [--repo]
//   set that signals failed      card R --status failed --did <summary | "run failed"> [--next] [--repo]
//   done or failed, then         card close Q --note "Run <state>" for each question still open
//   anything else                no call, no spawn
// --next is the run's delivery line. A close that finds no card (message_not_found) is fine: the item was written while
// rookery was absent or the bridge was off. A ref longer than rookery's 128 characters keeps the first part of the id
// and adds a hash of the whole id.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export const SOURCE = 'bork-desk';
const TIMEOUT_MS = 3000;
const ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'ROOKERY_HOME'];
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

// The rookery executable, or null. No spawn.
export function findRookery(env) {
  if (env.ROOKERY_BIN !== undefined && env.ROOKERY_BIN !== '') return isAbsolute(env.ROOKERY_BIN) && isExe(env.ROOKERY_BIN) ? env.ROOKERY_BIN : null;
  for (const d of String(env.PATH ?? '').split(delimiter)) {
    if (!d || !isAbsolute(d)) continue;
    const p = join(d, 'rookery');
    if (isExe(p)) return p;
  }
  return null;
}

const readOnly = (env) => env.ROOKERY_READONLY !== undefined && env.ROOKERY_READONLY !== '' && env.ROOKERY_READONLY !== '0';
const clip = (s, n) => String(s ?? '').slice(0, n);
const asked = (rec) => clip(String(rec.goal ?? '').trim() || `run ${rec.id}`, 2000);

// The calls one command makes, in order: { args, ignore } where ignore lists the error reasons that are fine.
export function plan(cmd, info) {
  const { rec, dir } = info;
  if (!rec?.id) return [];
  const channel = `runs/${runSlug(rec.id)}`;
  const repo = rec.repo ? ['--repo', rec.repo] : [];
  const card = (ref, flags) => ({ args: ['card', channel, '--source', SOURCE, '--source-ref', ref, '--asked', asked(rec), ...flags, ...repo], ignore: [] });
  const close = (ref, flag, text) => ({ args: ['card', 'close', '--source', SOURCE, '--source-ref', ref, flag, clip(text, MAX_TEXT)], ignore: ['message_not_found'] });
  const calls = [];

  if (cmd === 'ask') {
    const q = rec.questions?.find((x) => x.id === info.qid);
    if (q) {
      calls.push(card(refOf(rec.id, q.id), [
        '--status', 'needs-decision', '--did', `Asked ${q.id}`, '--question', clip(q.question, MAX_TEXT),
        '--options', JSON.stringify(q.options ?? []), '--recommendation', q.recommendation,
      ]));
    }
  } else if (cmd === 'answer') {
    const text = String(info.answer ?? '');
    calls.push(text ? close(refOf(rec.id, info.qid), '--answer', text) : close(refOf(rec.id, info.qid), '--note', `Answered by ${info.by ?? 'user'}`));
  } else if (cmd === 'withdraw') {
    calls.push(close(refOf(rec.id, info.qid), '--note', `Withdrawn: ${info.note ?? `withdrew ${info.qid}`}`));
  }

  const run = refOf(rec.id, 'run');
  const summary = String(rec.summary ?? '').trim();
  const next = rec.delivery ? ['--next', clip(rec.delivery, 2000)] : [];
  if (cmd === 'set' && info.signalled && ['blocked', 'done', 'failed'].includes(rec.state)) {
    const did = clip(summary || `run ${rec.state}`, 4000);
    if (rec.state === 'blocked') calls.push(card(run, ['--status', 'blocked', '--did', did, '--question', clip(summary || `Run ${rec.id} is blocked.`, MAX_TEXT), ...next]));
    if (rec.state === 'done') {
      const notes = join(dir, 'notes.md');
      calls.push(card(run, ['--status', 'done', '--did', did, '--proof-file', existsSync(notes) ? notes : join(dir, 'run.json'), ...next]));
    }
    if (rec.state === 'failed') calls.push(card(run, ['--status', 'failed', '--did', did, ...next]));
    if (rec.state !== 'blocked') {
      for (const q of rec.questions ?? []) if (q.status === 'open') calls.push(close(refOf(rec.id, q.id), '--note', `Run ${rec.state}`));
    }
  } else if (info.from === 'blocked' && ['running', 'needs-me'].includes(rec.state)) {
    calls.push(close(run, '--note', rec.state === 'running' ? 'running again' : `now ${rec.state}`));
  }
  return calls;
}

const childEnv = (env) => Object.fromEntries(ENV_KEYS.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));

const OUT_OF_TIME = (verb) => ({ reason: 'timeout', text: `rookery ${verb} timed out: the bridge's ${TIMEOUT_MS / 1000} s limit ran out` });
const START_ERRORS = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC']);

// Null when the command's time has run out before this call.
function spawnRookery(bin, args, { env, cwd, deadline }) {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  return spawnSync(bin, args, { cwd, env: childEnv(env), encoding: 'utf8', timeout: left, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The reason and message of a failed call, from rookery's --json stderr line when it gave one.
function failure(r, verb) {
  if (r === null || r.error?.code === 'ETIMEDOUT') return OUT_OF_TIME(verb);
  if (r.error) {
    const code = r.error.code ?? r.error.message;
    return START_ERRORS.has(r.error.code) ? { reason: 'spawn', text: `rookery ${verb} could not start: ${code}` } : { reason: 'spawn', text: `rookery ${verb} failed: ${code}` };
  }
  if (r.signal && r.status === null) return { reason: 'signal', text: `rookery ${verb} was killed by ${r.signal}` };
  const last = String(r.stderr ?? '').trim().split('\n').at(-1) ?? '';
  try {
    const j = JSON.parse(last);
    if (j && typeof j.reason === 'string') return { reason: j.reason, text: `rookery ${verb}: ${j.reason}: ${j.message ?? ''}`.trim() };
  } catch { /* not JSON */ }
  return { reason: 'exit', text: `rookery ${verb} exited ${r.status}${last ? `: ${last}` : ''}` };
}

// Once per process: null when rookery is usable, else the reason it is not.
let checked;
function checkVersion(bin, opts) {
  if (checked !== undefined) return checked;
  const r = spawnRookery(bin, ['version', '--json'], opts);
  // Out of time is this command's problem, not rookery's: the next command checks again.
  if (r === null || r.error?.code === 'ETIMEDOUT') return failure(r, 'version').text;
  if (r.error || r.status !== 0) checked = failure(r, 'version').text;
  else {
    let v = null;
    try { v = JSON.parse(r.stdout)?.integration ?? null; } catch { /* unparseable */ }
    checked = typeof v === 'string' && /^1\.\d+\.\d+/.test(v) ? null : `rookery integration ${typeof v === 'string' ? clip(v, 40) : 'unknown'} is not supported; need 1.x`;
  }
  return checked;
}

// Throws an Error whose message is the one line runs.mjs prints.
export function mirror(cmd, info, env = process.env) {
  if (!info || readOnly(env)) return;
  const calls = plan(cmd, info);
  if (!calls.length) return;
  const bin = findRookery(env);
  if (!bin) return;
  const opts = { env, cwd: info.dir, deadline: Date.now() + TIMEOUT_MS };
  const bad = checkVersion(bin, opts);
  if (bad) throw new Error(bad);
  for (const { args, ignore } of calls) {
    const r = spawnRookery(bin, [...args, '--name', 'general', '--json'], opts);
    if (r && !r.error && r.status === 0) continue;
    const f = failure(r, args[1] === 'close' ? 'card close' : 'card');
    if (ignore.includes(f.reason)) continue;
    throw new Error(f.text);
  }
}
