// proof.mjs — structured proof. Commands run and files are copied BEFORE any transaction (C6f); the rules are pure.
import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { fail, usage } from './errors.mjs';
import { storeBuffer, storeFile } from './files.mjs';
import { BUILTIN, checkBlockData } from './schemas.mjs';
import { cut, MAX_ATTACHMENTS, MAX_FILE_BYTES } from './util.mjs';

const PROOF = BUILTIN['rookery-proof@1'];
const OUTPUT_TAIL = 4000;
export const DEFAULT_RUN_TIMEOUT_MS = 10 * 60_000;
const FILE_KINDS = ['diff', 'screenshot', 'log', 'report'];

export const proofBlock = (item) => ({ schema: 'rookery-proof', version: 1, data: item });

// Rules 1, 2 and 5. status 'done' covers complete and a done card; a failed or blocked card keeps failing evidence.
export function checkProofRules(items, { requireVerified = false, status = 'done' } = {}) {
  if (status !== 'done') return;
  if (!items.some((i) => ['command', 'file', 'url'].includes(i.kind))) fail('proof_required', 'completing needs proof of kind command, file or url; a note does not count', "add --run '<your test command>'");
  const failing = items.find((i) => i.kind === 'command' && i.exitCode !== 0);
  if (failing) fail('proof_failed', `the command ${JSON.stringify(cut(failing.command, 80))} exited ${failing.exitCode}`, 'fix it and rerun, or report the failure with rookery tasks fail');
  if (requireVerified && !items.some((i) => i.kind === 'command' && i.verified === true && i.exitCode === 0)) {
    fail('proof_unverified', 'this task needs a command that rookery ran and that exited 0', "add --run '<your test command>'");
  }
}

// Run a command with /bin/sh -c in the current directory. The caller's own environment (R: the command is the caller's own).
export function runCommand(command, { env = process.env, timeoutMs = DEFAULT_RUN_TIMEOUT_MS, stream = false, cwd = process.cwd() } = {}) {
  return new Promise((done, reject) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0;
    let timedOut = false;
    let tooBig = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const take = (buf) => {
      if (stream) process.stderr.write(buf);
      size += buf.length;
      if (size > MAX_FILE_BYTES) { tooBig = true; child.kill('SIGKILL'); return; }
      chunks.push(buf);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (tooBig) { reject(Object.assign(new Error('output too large'), { tooBig: true })); return; }
      done({ exitCode: timedOut ? 124 : code ?? (signal ? 128 + 15 : 1), output: Buffer.concat(chunks) });
    });
  });
}

// A command rookery ran itself: the item is verified and its full output becomes an attachment.
export async function commandItem(home, command, opts) {
  let r;
  try { r = await runCommand(command, opts); } catch (e) {
    if (e.tooBig) fail('proof_too_large', 'the command output is over 25 MB', 'write a smaller output or redirect it to a file');
    throw e;
  }
  const att = storeBuffer(home, r.output, 'command-output.txt');
  const item = {
    kind: 'command', summary: `ran ${cut(command, 120)}, exit ${r.exitCode}`, command, exitCode: r.exitCode,
    output: r.output.toString('utf8').slice(-OUTPUT_TAIL), outputFile: att, verified: true,
  };
  return { item, attachment: att };
}

function fileItem(home, path, kind, surface) {
  if (!isAbsolute(path) && surface === 'mcp') fail('invalid_path', `a file path must be absolute: ${JSON.stringify(cut(path, 80))}`, 'pass an absolute path');
  const abs = resolve(path);
  const file = storeFile(home, abs, () => fail('proof_missing_file', `no file at ${JSON.stringify(cut(abs, 120))}`, 'check the path'));
  const label = FILE_KINDS.includes(kind) ? kind : 'file';
  return { item: { kind: 'file', summary: `${label}: ${file.name}`, file, verified: true }, attachment: file };
}

// A caller's own item (CLI --proof, MCP proof). `verified` from the caller is never kept.
function callerItem(home, raw, surface) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid_block', 'a proof item is an object');
  const kind = raw.kind;
  if (kind === 'file') {
    if (typeof raw.path !== 'string' || !raw.path) fail('invalid_block', 'a file proof item needs a path');
    const r = fileItem(home, raw.path, raw.fileKind, surface);
    if (typeof raw.summary === 'string' && raw.summary) r.item.summary = cut(raw.summary, 500);
    return r;
  }
  const item = { kind, summary: typeof raw.summary === 'string' ? raw.summary : '' };
  if (kind === 'command') {
    if (typeof raw.command !== 'string' || !raw.command || !Number.isInteger(raw.exitCode)) fail('invalid_block', 'a command proof item needs command (text) and exitCode (integer)');
    item.command = raw.command;
    item.exitCode = raw.exitCode;
    if (typeof raw.output === 'string') item.output = raw.output.slice(-OUTPUT_TAIL);
    if (!item.summary) item.summary = `reported ${cut(raw.command, 120)}, exit ${raw.exitCode}`;
  } else if (kind === 'url') {
    let u;
    try { u = new URL(raw.url); } catch { fail('invalid_block', 'a url proof item needs a valid url'); }
    if (!['http:', 'https:'].includes(u.protocol)) fail('invalid_block', 'a url proof item needs an http or https url');
    item.url = u.href;
    if (!item.summary) item.summary = `url: ${cut(u.href, 120)}`;
  } else if (kind !== 'note') fail('invalid_block', `proof kind ${JSON.stringify(String(kind).slice(0, 20))} is not command, file, url or note`);
  item.summary = cut(item.summary, 500);
  item.verified = false;
  return { item };
}

// Build every proof item for one write, outside any transaction. Returns { items, attachments }.
export async function prepareProof(ctx, { runs = [], files = [], urls = [], items = [], runTimeoutMs, stream = false, home }) {
  const out = [];
  const attachments = [];
  const add = (r) => { out.push(r.item); if (r.attachment && !attachments.some((a) => a.id === r.attachment.id)) attachments.push(r.attachment); };
  for (const command of runs) add(await commandItem(home, command, { env: ctx.env, timeoutMs: runTimeoutMs, stream }));
  for (const f of files) add(fileItem(home, f.path, f.kind, ctx.surface));
  for (const url of urls) add(callerItem(home, { kind: 'url', url }, ctx.surface));
  for (const raw of items) add(callerItem(home, raw, ctx.surface));
  for (const i of out) checkBlockData(PROOF, i);
  if (attachments.length > MAX_ATTACHMENTS) usage(`${attachments.length} attachments`, `at most ${MAX_ATTACHMENTS} attachments for each message`);
  return { items: out, attachments };
}
