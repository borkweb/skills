// test_taskrun.mjs — `tasks run` and lease handling (C17b, C19h). Real processes and real timers; each case is small.
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { newRook, rk, rkAsync, sleep } from './testkit.mjs';

const NODE = process.execPath;
const mkTask = (b) => rk(b, ['tasks', 'create', 'run', 'to run']).out.trim();
const state = (b, id) => rk(b, ['read', id, '--json']).json().task.state;

test('a lease request is clamped to 1 s and to 24 h, and tasks run renews before expiry', () => {
  const b = newRook();
  const low = rk(b, ['tasks', 'claim', mkTask(b), '--lease', '0s', '--json']).json();
  assert.equal(low.leaseMs, 1000);
  const high = rk(b, ['tasks', 'claim', mkTask(b), '--lease', '99d', '--json']).json();
  assert.equal(high.leaseMs, 86_400_000);

  const id = mkTask(b);
  const run = rk(b, ['tasks', 'run', id, '--lease', '1s', '--', NODE, '-e', 'setTimeout(() => {}, 2500)']);
  assert.equal(run.code, 0, run.err);
  assert.equal(state(b, id), 'completed');
  const types = rk(b, ['events', '--re', id, '--json']).json().events.map((e) => e.type);
  assert.ok(!types.includes('task.expired'), 'the lease never lapsed');
  assert.ok(types.filter((t) => t === 'task.renewed').length >= 2, 'it renewed while the command ran');
});

test('tasks run exits with the child code, completes on 0 with verified proof, fails on non-zero and releases on SIGTERM', async () => {
  const b = newRook();
  const ok = mkTask(b);
  const r0 = rk(b, ['tasks', 'run', ok, '--', NODE, '-e', 'console.log("hello from the child")']);
  assert.equal(r0.code, 0, r0.err);
  assert.match(r0.out, /hello from the child/);
  const done = rk(b, ['read', ok, '--json']).json();
  assert.equal(done.task.state, 'completed');
  const block = done.replies[0].blocks[0].data;
  assert.deepEqual([block.kind, block.verified, block.exitCode], ['command', true, 0]);
  assert.match(block.output, /hello from the child/);

  const bad = mkTask(b);
  const r3 = rk(b, ['tasks', 'run', bad, '--', NODE, '-e', 'process.exit(3)']);
  assert.equal(r3.code, 3);
  const failed = rk(b, ['read', bad, '--json']).json().task;
  assert.deepEqual([failed.state, /exit 3/.test(failed.reason)], ['failed', true]);

  const term = mkTask(b);
  const pidFile = join(b.root, 'child.pid');
  let proc;
  const pending = rkAsync(b, ['tasks', 'run', term, '--', NODE, '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`], {}, { onStart: (p) => { proc = p; } });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
  assert.ok(existsSync(pidFile), 'the child started');
  const childPid = Number(readFileSync(pidFile, 'utf8'));
  proc.kill('SIGTERM');
  const res = await pending;
  assert.equal(res.code, 143);
  assert.equal(state(b, term), 'ready', 'the claim was released');
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'the child got SIGTERM');
});

test('tasks run with a command that cannot start gives the claim back at once (N5)', () => {
  const b = newRook();
  const id = mkTask(b);
  const r = rk(b, ['tasks', 'run', id, '--', join(b.root, 'no-such-binary')]);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /cannot run/);
  assert.equal(state(b, id), 'ready', 'a spawn error released the claim');
  assert.equal(rk(b, ['tasks', 'claim', id]).code, 0, 'another claimer can take it now');
});
