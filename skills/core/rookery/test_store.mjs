// test_store.mjs — the store: a safe concurrent first open, private modes, a newer schema, a quiet stderr (C2a, C2b, C2c).
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { env, newRook, rk, rkAsync, sleep } from './testkit.mjs';

const mode = (p) => (statSync(p).mode & 0o777).toString(8);

test('eight processes that open a new store at once all succeed with one schema, and every path is private', async () => {
  const b = newRook();
  const note = join(b.root, 'note.txt');
  writeFileSync(note, 'attachment body');
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => rkAsync(b, ['post', `race/${i}`, `hello ${i}`, '--attach', note, '--json'])));
  for (const r of runs) assert.deepEqual([r.code, r.err], [0, ''], r.err);

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'messages'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 8);
  db.close();

  // -wal and -shm exist only while a process holds the store open: stat them under a running wait.
  let waiter;
  const pending = rkAsync(b, ['wait', '--timeout', '20s'], {}, { onStart: (p) => { waiter = p; } });
  for (let i = 0; i < 60 && !existsSync(join(b.rk, 'general.db-shm')); i++) await sleep(50);
  const stored = readdirSync(join(b.rk, 'files'));
  assert.equal(stored.length, 1, 'one attachment body, stored once by its hash');
  const paths = {
    [b.rk]: '700', [join(b.rk, 'files')]: '700', [join(b.rk, 'general.db')]: '600', [join(b.rk, 'general.db-wal')]: '600',
    [join(b.rk, 'general.db-shm')]: '600', [join(b.rk, 'files', stored[0])]: '600',
  };
  const seen = Object.fromEntries(Object.keys(paths).map((p) => [p, mode(p)]));
  waiter.kill('SIGKILL');
  await pending;
  assert.deepEqual(seen, paths);
});

test('a store with a newer user_version fails with store_too_new on a read and on a write', async () => {
  const b = newRook();
  assert.equal(rk(b, ['post', 'c/x', 'seed']).code, 0);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'));
  db.exec('PRAGMA user_version = 2');
  db.close();
  for (const args of [['read', 'c/x'], ['post', 'c/x', 'more']]) {
    const r = rk(b, [...args, '--json']);
    assert.equal(r.code, 1, args[0]);
    const e = r.errJson();
    assert.equal(e.reason, 'store_too_new');
    assert.match(e.hint, /Update the bork plugin and restart the session/);
  }
});

test('a successful command prints nothing on stderr, not even the SQLite ExperimentalWarning', () => {
  const b = newRook();
  const r = rk(b, ['post', 'c/x', 'quiet']);
  assert.deepEqual([r.code, r.err], [0, '']);
  assert.match(r.out.trim(), /^msg_[0-9a-z]+$/);
});

test('a Node without node:sqlite fails a write with sqlite_unavailable and exit 1', () => {
  const b = newRook();
  const r = spawnSync(process.execPath, ['--no-experimental-sqlite', join(import.meta.dirname, 'rookery.mjs'), 'post', 'c/x', 'hi', '--json'], { env: { PATH: process.env.PATH, HOME: b.home, ROOKERY_HOME: b.rk, ROOKERY_PROFILE: 'tester' }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stderr).reason, 'sqlite_unavailable');
  assert.ok(!existsSync(join(b.rk, 'general.db')), 'nothing was created');
});

test('a store another process holds past the busy wait fails with a hint to run the command again, not to use MCP (N9)', async () => {
  const b = newRook();
  assert.equal(rk(b, ['post', 'c/x', 'seed']).code, 0);
  const { DatabaseSync } = await import('node:sqlite');
  const { openStore } = await import('./lib/store.mjs');
  const e = env(b);
  const store = await openStore({ env: e, busyMs: 200 });
  const holder = new DatabaseSync(join(b.rk, 'general.db'));
  holder.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => store.tx(() => {}), (err) => err.code === 'store_unwritable' && /run the command again/.test(err.hint) && !/MCP/.test(err.hint));
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    store.close();
  }
});

test('tryTx, which the watcher lease renewal uses, gives up at once on a held lock and restores the busy wait (N11)', async () => {
  const b = newRook();
  assert.equal(rk(b, ['post', 'c/x', 'seed']).code, 0);
  const { DatabaseSync } = await import('node:sqlite');
  const { openStore } = await import('./lib/store.mjs');
  const store = await openStore({ env: env(b) }); // the default 5 s busy wait
  const holder = new DatabaseSync(join(b.rk, 'general.db'));
  holder.exec('BEGIN IMMEDIATE');
  try {
    const t0 = Date.now();
    assert.equal(store.tryTx(() => {}), false, 'a held lock is not an error');
    assert.ok(Date.now() - t0 < 1000, `tryTx waited ${Date.now() - t0} ms`);
    assert.equal(store.busyMs, 5000);
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000, 'the busy wait is back for ordinary writes');
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
  assert.equal(store.tryTx(() => {}), true, 'with no lock it commits');
  store.close();
});
