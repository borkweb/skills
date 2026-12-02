// testkit.mjs — fixtures for the rookery tests (not a test file). Every test builds its environment from scratch:
// a temporary HOME, AGENT_HANDOFFS_DIR and ROOKERY_HOME, and a PATH without the live herdr (the desk testkit's stubs).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newBox, NODE, stubPath } from '../desk/testkit.mjs';
import { makeCtx } from './lib/model.mjs';
import { resolveActor } from './lib/actor.mjs';
import { openStore } from './lib/store.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI = join(HERE, 'rookery.mjs');
export const MCP = join(HERE, 'mcp.mjs');
export { NODE };

export function newRook() {
  const b = newBox();
  b.rk = join(b.root, 'rookery-home');
  return b;
}

// watch gives herdr only named herdr variables, so the desk stub's HERDR_STUB_* settings cannot ride in the environment. A
// wrapper herdr loads them from the file beside it, then requires the desk stub into the same process (a killed wrapper
// leaves no child). One directory per distinct setting, so a watch still running never reads a later call's settings.
function herdrWrapper(b, settings) {
  const json = JSON.stringify(settings);
  const dir = join(b.root, `herdr-${createHash('sha256').update(json).digest('hex').slice(0, 16)}`);
  if (existsSync(join(dir, 'herdr'))) return dir;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'herdr-stub.json'), json);
  writeFileSync(join(dir, 'herdr'), `#!/usr/bin/env node\nObject.assign(process.env, JSON.parse(require('node:fs').readFileSync(__dirname + '/herdr-stub.json', 'utf8')));\nrequire(${JSON.stringify(join(b.bin, 'herdr'))});\n`, { mode: 0o755 });
  return dir;
}

// An undefined value in `extra` removes the variable.
export function env(b, extra = {}) {
  const e = { PATH: undefined, HOME: b.home, AGENT_HANDOFFS_DIR: b.handoffs, BORK_RUNS_HOME: b.runs, ROOKERY_HOME: b.rk, ROOKERY_PROFILE: 'tester', HERDR_STUB_LOG: b.log, ...extra };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  if (!('PATH' in extra)) e.PATH = `${herdrWrapper(b, Object.fromEntries(Object.entries(e).filter(([k]) => k.startsWith('HERDR_STUB_'))))}:${stubPath(b)}`;
  return e;
}

const wrap = (r) => ({ code: r.status ?? r.code, out: r.stdout ?? r.out, err: r.stderr ?? r.err, json: () => JSON.parse(r.stdout ?? r.out), errJson: () => JSON.parse((r.stderr ?? r.err).trim()) });

export function rk(b, args, extra = {}, opts = {}) {
  return wrap(spawnSync(NODE, [CLI, ...args], { env: env(b, extra), encoding: 'utf8', timeout: 40_000, cwd: opts.cwd ?? b.root, input: opts.input }));
}

export function rkAsync(b, args, extra = {}, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(NODE, [CLI, ...args], { env: env(b, extra), cwd: opts.cwd ?? b.root });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code, sig) => resolve(wrap({ code, out, err, sig })));
    opts.onStart?.(p);
  });
}

// An in-process context on the box's store: the domain functions without a spawn.
export async function inproc(b, { as = 'tester', extra = {} } = {}) {
  const e = env(b, { ROOKERY_PROFILE: undefined, ...extra });
  const store = await openStore({ env: e });
  const ctx = makeCtx({ store, env: e, ...resolveActor(e, { as }) });
  return { ctx, store, close: () => store.close() };
}

// Run a rookery command as another profile on the same store.
export const as = (b, profile, args, extra = {}) => rk(b, args, { ROOKERY_PROFILE: profile, ...extra });

// Speak newline-delimited JSON-RPC to mcp.mjs. messages: objects; returns the parsed stdout lines.
export async function mcpSession(b, messages, extra = {}, { nodeArgs = [], exactEnv } = {}) {
  const p = spawn(NODE, [...nodeArgs, MCP], { env: exactEnv ?? env(b, extra), cwd: b.root });
  let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  const closed = new Promise((r) => p.on('close', (code) => r(code)));
  for (const m of messages) p.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
  p.stdin.end();
  const code = await closed;
  return { code, err, lines: out.split('\n').filter(Boolean), replies: out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }) };
}

export const INIT = (name = 'Test Client', v = '2025-06-18') => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v, clientInfo: { name } } });
export const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
export const toolJson = (reply) => JSON.parse(reply.result.content[0].text);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
