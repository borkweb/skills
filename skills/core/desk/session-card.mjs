#!/usr/bin/env node
// session-card.mjs — keeps one waystone card for each Claude Code or Codex session, so the board shows every session in
// motion, its repo and branch, and the model that did the work.
//
// Hook: Stop (after each turn) and SessionEnd, for both harnesses. It reads the hook's JSON from stdin, updates a small
// state file, then hands the write to a detached child and exits 0 at once, so a turn never waits on waystone. It prints
// nothing and never blocks, whatever fails.
//
// The card: channel sessions/<repo slug> (sessions/other outside a git repo), source bork-session, ref
// <harness>:<session id>, so each turn updates the same card in place. Status in-progress after each turn, done with the
// state file as proof at SessionEnd. Labels: session=<harness>:<first 8 of the id> (the same form as waystone's actor),
// session-id, harness, model (the latest assistant turn's), and run=<run id> when BORK_RUN_DIR names a live run. --repo and --branch come
// from git in the hook's cwd.
//
// State: <AGENT_HANDOFFS_DIR or ~/.agent-handoffs>/sessions/<harness>-<session id>.json:
//   { harness, session_id, first_at, last_at, ended_at, turns, models, asked, cwd, repo, branch, run, channel }
// The channel is fixed on the first turn: waystone keeps a source card in the channel it was made in. The run label is
// set only while the run BORK_RUN_DIR names is running, needs-me or blocked. A Stop write that runs after SessionEnd
// has marked the state ended is skipped, so a late write cannot undo done.
//
// Off when BORK_SESSION_CARD=0, when WAYSTONE_READONLY is set (an offload builder), when WAYSTONE_BRIDGE=0, or when no
// waystone is found (WAYSTONE_BIN, else PATH). BORK_SESSION_CARD_SYNC=1 writes inline instead of detached (tests).
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findWaystone, readOnly } from './waystone-bridge.mjs';

export const SOURCE = 'bork-session';
const TIMEOUT_MS = 5000;
const ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'WAYSTONE_HOME'];
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;
const clip = (s, n) => String(s ?? '').slice(0, n);
// At most n bytes of UTF-8, cut on a character boundary: waystone limits a label value to 256 bytes.
export function clipBytes(s, n) {
  let out = '';
  for (const ch of String(s ?? '')) {
    if (Buffer.byteLength(out + ch) > n) break;
    out += ch;
  }
  return out;
}
const firstLine = (s) => String(s ?? '').trim().split('\n').find((l) => l.trim()) ?? '';

function readSlice(path, fromEnd, bytes) {
  try {
    const size = statSync(path).size;
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    const fd = openSync(path, 'r');
    try { readSync(fd, buf, 0, n, fromEnd ? size - n : 0); } finally { closeSync(fd); }
    return buf.toString('utf8');
  } catch { return ''; }
}

// claude or codex, and the session id, from the hook input; null when there is no session id.
export function sessionOf(input, env) {
  const id = String(input?.session_id ?? '').trim().replace(/[^A-Za-z0-9-]/g, '');
  if (!id) return null;
  const t = String(input?.transcript_path ?? '');
  const codex = t.includes('/.codex/') || (!env.CLAUDE_CODE_SESSION_ID && Boolean(env.CODEX_SESSION_ID || env.CODEX_HOME));
  return { harness: codex ? 'codex' : 'claude', id };
}

// The model of the newest assistant turn, or null: the hook input's model (Codex), else the last Claude assistant
// record's message.model or Codex turn_context's payload.model in the transcript tail. A model named inside a tool
// input (an Agent call's model) is not the session's model. "<synthetic>" is Claude Code's placeholder, not a model.
export function modelOf(input) {
  if (typeof input?.model === 'string' && input.model.trim()) return clipBytes(input.model.trim(), 200);
  const lines = readSlice(String(input?.transcript_path ?? ''), true, TAIL_BYTES).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    const m = o?.type === 'assistant' ? o.message?.model : o?.type === 'turn_context' ? o.payload?.model : null;
    if (typeof m === 'string' && m.trim() && m !== '<synthetic>') return clipBytes(m.trim(), 200);
  }
  return null;
}

// The first thing the person typed in the session, or null. Claude: a user line whose content is text. Codex: the
// user_message event, or a user message that is not AGENTS.md or environment context. Other text that starts with "<" is injected context, not the person.
export function firstPrompt(path) {
  for (const line of readSlice(String(path ?? ''), false, HEAD_BYTES).split('\n')) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    let text = null;
    if (o?.type === 'user' && !o.isMeta && o.message?.role === 'user') {
      const c = o.message.content;
      text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((x) => x?.type === 'text')?.text ?? null : null;
    } else if (o?.type === 'event_msg' && o.payload?.type === 'user_message') text = o.payload.message;
    else if (o?.type === 'response_item' && o.payload?.role === 'user' && Array.isArray(o.payload.content)) {
      // Codex puts AGENTS.md and its environment context in user messages too.
      text = o.payload.content.map((x) => x?.text).find((t) => typeof t === 'string' && t.trim() && !/^\s*(<|# AGENTS\.md instructions)/.test(t)) ?? null;
    }
    if (typeof text !== 'string') continue;
    // A slash command with arguments counts as typed: "/bork:do <args>". One with none (/clear) does not.
    const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
    if (cmd) {
      const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
      if (args) return clip(`${cmd[1].trim()} ${args}`, 300);
      continue;
    }
    if (text.trim() && !text.trim().startsWith('<')) return clip(text.trim(), 300);
  }
  return null;
}

// git gets an allowlisted env: a session's GIT_DIR or GIT_WORK_TREE must not change the repo it reports.
const GIT_ENV = { ...Object.fromEntries(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'], env: GIT_ENV });
  return r.status === 0 ? r.stdout.trim() : null;
}

const slugOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64).replace(/[^a-z0-9]+$/, '') || 'other';

function stateDir(env) {
  return join(env.AGENT_HANDOFFS_DIR || join(env.HOME || homedir(), '.agent-handoffs'), 'sessions');
}

// The run BORK_RUN_DIR names, only while that run is live: a shell that still exports a finished run's dir must not
// tie a new session to it.
const LIVE_RUN = new Set(['running', 'needs-me', 'blocked']);
function runOf(env) {
  const d = env.BORK_RUN_DIR;
  if (!d) return null;
  try {
    const rec = JSON.parse(readFileSync(join(d, 'run.json'), 'utf8'));
    return LIVE_RUN.has(rec?.state) && typeof rec.id === 'string' && rec.id ? rec.id : null;
  } catch { return null; }
}

export function isHeadless(input, env = {}) {
  if (env.BORK_SESSION_CARD_HEADLESS === '1') return false;
  if (input?.headless === true) return true;
  if (env.BORK_EVAL === '1' || env.CLAUDE_CODE_NONINTERACTIVE === '1' || env.CODEX_NONINTERACTIVE === '1') return true;
  if (env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli' || env.CLAUDE_CODE_ENTRYPOINT === 'print') return true;
  return false;
}

// Updates the state file and returns the waystone argv, or null when the hook does nothing. The argv carries the state
// file's path as .stateFile.
export function prepare(input, env, now = new Date().toISOString()) {
  if (env.BORK_SESSION_CARD === '0' || env.WAYSTONE_BRIDGE === '0' || readOnly(env) || isHeadless(input, env)) return null;
  const sess = sessionOf(input, env);
  if (!sess) return null;
  const ended = input.hook_event_name === 'SessionEnd';
  const dir = stateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${sess.harness}-${sess.id}.json`);
  let st = {};
  try { st = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first turn */ }
  const cwd = String(input.cwd || st.cwd || env.PWD || process.cwd());
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  const branch = top ? git(cwd, ['branch', '--show-current']) || null : null;
  const model = modelOf(input);
  const models = [...new Set([...(st.models ?? []), ...(model ? [model] : [])])];
  // A source card keeps the channel it was made in, so the first turn's channel holds even when the cwd moves on.
  const channel = st.channel ?? `sessions/${slugOf(top ? basename(top) : 'other')}`;
  st = {
    harness: sess.harness, session_id: sess.id, first_at: st.first_at ?? now, last_at: now,
    // A Stop that another Stop hook refused fires again with stop_hook_active; it is the same turn.
    ended_at: ended ? now : null, turns: (st.turns ?? 0) + (ended || input.stop_hook_active === true ? 0 : 1), models,
    asked: st.asked ?? firstPrompt(input.transcript_path), cwd, repo: top, branch, run: runOf(env), channel,
  };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);

  const short = `${sess.harness}:${sess.id.slice(0, 8)}`;
  const where = top ? basename(top) : 'other';
  const last = firstLine(input.last_assistant_message);
  const did = [
    `${ended ? 'Ended' : 'Active'} after ${st.turns} turn${st.turns === 1 ? '' : 's'}, from ${st.first_at} to ${now}.`,
    models.length ? `Models: ${models.join(', ')}.` : null,
    last ? `Last reply: ${clip(last, 400)}` : null,
  ].filter(Boolean).join('\n');
  const labels = { session: short, 'session-id': clipBytes(sess.id, 256), harness: sess.harness, ...(model ? { model } : {}), ...(st.run ? { run: clipBytes(st.run, 256) } : {}) };
  return Object.assign([
    'card', channel, '--source', SOURCE, '--source-ref', clip(`${sess.harness}:${sess.id}`, 128),
    '--asked', st.asked || `Session ${short} in ${where}`, '--status', ended ? 'done' : 'in-progress', '--did', did,
    ...(ended ? ['--proof-file', file] : []),
    ...(top ? ['--repo', top] : []), ...(branch ? ['--branch', branch] : []),
    ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
    '--name', 'general', '--json',
  ], { stateFile: file });
}

const childEnv = (env) => Object.fromEntries(ENV_KEYS.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));

export function write(bin, args, env, stateFile = null) {
  if (stateFile && args.includes('in-progress')) {
    try { if (JSON.parse(readFileSync(stateFile, 'utf8')).ended_at) return; } catch { /* write anyway */ }
  }
  spawnSync(bin, args, { env: childEnv(env), stdio: 'ignore', timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
}

async function readStdin() {
  let data = '';
  process.stdin.setEncoding('utf8');
  const timer = setTimeout(() => process.stdin.destroy(), 1000);
  try { for await (const chunk of process.stdin) data += chunk; } catch { /* closed */ }
  clearTimeout(timer);
  return data;
}

async function main() {
  if (process.argv[2] === '--write') {
    const { bin, args, file } = JSON.parse(process.env.BORK_SESSION_CARD_JOB ?? '{}');
    if (bin && Array.isArray(args)) write(bin, args, process.env, file);
    return;
  }
  let input;
  try { input = JSON.parse(await readStdin()); } catch { return; }
  const env = process.env;
  const bin = findWaystone(env);
  if (!bin) return;
  const args = prepare(input, env);
  if (!args) return;
  if (env.BORK_SESSION_CARD_SYNC === '1') { write(bin, args, env, args.stateFile); return; }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--write'], {
    detached: true, stdio: 'ignore', env: { ...childEnv(env), BORK_SESSION_CARD_JOB: JSON.stringify({ bin, args, file: args.stateFile }) },
  });
  child.on('error', () => {});
  child.unref();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {}).finally(() => { process.exitCode = 0; });
}
