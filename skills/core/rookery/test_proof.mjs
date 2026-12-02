// test_proof.mjs — the proof rules: what counts, what rookery verifies, and that commands run outside every transaction.
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { call, INIT, mcpSession, newRook, rk, rkAsync, sleep, toolJson } from './testkit.mjs';

const item = (o) => JSON.stringify({ summary: 'evidence', ...o });
const note = item({ kind: 'note' });
const failing = item({ kind: 'command', command: 'make test', exitCode: 2 });
const claimed = (b, extra = []) => {
  const id = rk(b, ['tasks', 'create', 'ci', 'needs proof', ...extra]).out.trim();
  assert.equal(rk(b, ['tasks', 'claim', id]).code, 0);
  return id;
};
const card = (b, status, ...flags) => rk(b, ['card', 'cards/demo', '--status', status, '--asked', 'a', '--did', 'd', ...flags, '--json']);

test('a note alone does not satisfy the proof rule', () => {
  const b = newRook();
  const id = claimed(b);
  const t = rk(b, ['tasks', 'complete', id, '--proof', note, '--json']);
  assert.equal(t.code, 1);
  assert.equal(t.errJson().reason, 'proof_required');
  assert.match(t.errJson().hint, /--run/);
  const c = card(b, 'done', '--proof', note);
  assert.equal(c.errJson().reason, 'proof_required');
  assert.equal(rk(b, ['read', id, '--json']).json().task.state, 'claimed');
});

test('a failing command fails complete and a done card with proof_failed, and a failed card keeps it', () => {
  const b = newRook();
  const id = claimed(b);
  assert.equal(rk(b, ['tasks', 'complete', id, '--proof', failing, '--json']).errJson().reason, 'proof_failed');
  assert.equal(card(b, 'done', '--proof', failing).errJson().reason, 'proof_failed');
  const kept = card(b, 'failed', '--proof', failing);
  assert.equal(kept.code, 0);
  assert.equal(kept.json().message.blocks[0].data.proof[0].exitCode, 2);
});

test('a caller never sets verified; rookery verifies only what it ran, copied or hashed', async () => {
  const b = newRook();
  const file = join(b.root, 'report.txt');
  writeFileSync(file, 'report body');
  const digest = createHash('sha256').update('report body').digest('hex');

  // CLI: a caller's verified:true is stored as false
  const id = claimed(b);
  const finished = rk(b, ['tasks', 'complete', id, '--proof', item({ kind: 'command', command: 'x', exitCode: 0, verified: true }), '--json']).json();
  const reply = rk(b, ['read', finished.result, '--json']).json().message;
  assert.equal(reply.blocks[0].data.verified, false);

  // MCP: a command item is unverified; a file item with an absolute path is copied, hashed and verified
  const make = (n) => call(n, 'rookery_tasks', { op: 'create', channel: 'ci', text: `mcp task ${n}`, claim: true });
  const tasks = await mcpSession(b, [INIT(), make(2), make(3), make(4), make(5)]);
  const [t1, t2, t3, t4] = tasks.replies.slice(1).map((r) => toolJson(r).message.id);
  const done = (n, id, p) => call(n, 'rookery_tasks', { op: 'complete', id, proof: [p] });
  const mcp = await mcpSession(b, [
    INIT(),
    done(2, t1, { kind: 'command', summary: 's', command: 'x', exitCode: 0, verified: true }),
    done(3, t2, { kind: 'file', summary: 's', path: 'relative/report.txt' }),
    done(4, t3, { kind: 'file', summary: 's', path: join(b.root, 'missing.txt') }),
    done(5, t4, { kind: 'file', summary: 's', path: file, verified: false }),
  ]);
  const [, command, relative, missing, filed] = mcp.replies;
  const viaMcp = (reply) => rk(b, ['read', toolJson(reply).result, '--json']).json().message.blocks[0].data;
  assert.deepEqual([viaMcp(command).kind, viaMcp(command).verified], ['command', false]);
  assert.match(relative.result.content[0].text, /^invalid_path:/);
  assert.match(missing.result.content[0].text, /^proof_missing_file:/);
  const stored = viaMcp(filed);
  assert.deepEqual([stored.kind, stored.verified, stored.file.sha256, stored.file.size], ['file', true, digest, 11]);
});

test('--require-verified needs a command that rookery ran: a file alone is proof_unverified', () => {
  const b = newRook();
  const file = join(b.root, 'shot.txt');
  writeFileSync(file, 'x');
  const id = claimed(b, ['--require-verified']);
  const only = rk(b, ['tasks', 'complete', id, '--proof-file', file, '--json']);
  assert.equal(only.errJson().reason, 'proof_unverified');
  assert.equal(rk(b, ['tasks', 'complete', id, '--proof-file', file, '--run', 'true']).code, 0);
});

test('a raw post or reply with a rookery-* schema fails with reserved_schema through the CLI and MCP', async () => {
  const b = newRook();
  const id = rk(b, ['post', 'c/x', 'root']).out.trim();
  const data = JSON.stringify({ kind: 'note', summary: 's' });
  for (const args of [['post', 'c/x', data, '--schema', 'rookery-proof@1'], ['reply', id, data, '--schema', 'rookery-handoff@1']]) {
    assert.equal(rk(b, [...args, '--json']).errJson().reason, 'reserved_schema', args[0]);
  }
  const mcp = await mcpSession(b, [INIT(), call(2, 'rookery_post', { channel: 'c/x', blocks: [{ schema: 'rookery-proof@1', data: { kind: 'note', summary: 's' } }] })]);
  assert.match(mcp.replies[1].result.content[0].text, /^reserved_schema:/);
  assert.equal(rk(b, ['read', 'c/x', '--json']).json().threads.length, 1);
});

test('--run runs outside every transaction: another process posts while the command is still running', async () => {
  const b = newRook();
  const id = claimed(b);
  const started = join(b.root, 'started');
  const release = join(b.root, 'release');
  const script = `touch ${started}; while [ ! -f ${release} ]; do sleep 0.05; done`;
  const running = rkAsync(b, ['tasks', 'complete', id, '--run', script]);
  for (let i = 0; i < 100 && !existsSync(started); i++) await sleep(50);
  assert.ok(existsSync(started), 'the command is running');
  const t0 = Date.now();
  const during = rk(b, ['post', 'c/x', 'posted during the run'], { ROOKERY_PROFILE: 'other' });
  assert.equal(during.code, 0, during.err);
  assert.ok(Date.now() - t0 < 4000, 'the post did not wait for the command');
  writeFileSync(release, '');
  const done = await running;
  assert.equal(done.code, 0, done.err);
  assert.equal(rk(b, ['read', id, '--json']).json().task.state, 'completed');
});
