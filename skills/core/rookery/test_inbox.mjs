// test_inbox.mjs — what waits on the user: bridged questions, R8 reconciliation, task and watcher items, brief (C11a-C11c, C19e).
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { env as deskEnv, mkRepo, mkRun, QOPTS, readRec, run as deskRun } from '../desk/testkit.mjs';
import { as, inproc, newRook, rk } from './testkit.mjs';

const runs = (b, args, extra = {}) => deskRun(b, args, { ROOKERY_HOME: b.rk, ...extra });
const OFF = { ROOKERY_BRIDGE: '0' };
const items = (b, extra = {}) => rk(b, ['inbox', '--json'], extra).json().items;
const eventCount = (b) => rk(b, ['events', '--json']).json().events.length;

function bridged(b = newRook()) {
  const repo = mkRepo(b, 'target');
  const { id, dir } = mkRun(b, { goal: 'ship it', slug: 'job', extra: ['--repo', repo], env: OFF });
  assert.equal(runs(b, ['ask', id, '--question', 'Which one?', '--options', QOPTS, '--recommendation', 'A']).code, 0);
  return { b, id, dir };
}

test('a bridged card leaves the inbox when run.json closes its question, and an unreadable run.json leaves it open without a write', () => {
  const { b, id, dir } = bridged();
  assert.equal(items(b).length, 1);
  const rows = [
    ['run.json is missing', () => { rmSync(join(dir, 'run.json'), { force: true }); }],
    ['run.json is a directory', () => { rmSync(join(dir, 'run.json'), { force: true }); mkdirSync(join(dir, 'run.json')); }],
  ];
  const saved = readRec(dir);
  for (const [name, breakIt] of rows) {
    breakIt();
    const before = eventCount(b);
    assert.equal(items(b).length, 1, name);
    assert.equal(eventCount(b), before, `${name}: reading wrote nothing`);
    rmSync(join(dir, 'run.json'), { recursive: true, force: true });
    writeFileSync(join(dir, 'run.json'), `${JSON.stringify(saved, null, 2)}\n`);
  }
  chmodSync(join(dir, 'run.json'), 0o000);
  assert.equal(items(b).length, 1, 'mode 000');
  chmodSync(join(dir, 'run.json'), 0o600);

  assert.equal(runs(b, ['answer', id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge'], OFF).code, 0);
  assert.equal(items(b).length, 0, 'answered in run.json without the bridge');

  runs(b, ['set', id, '--state', 'blocked', '--summary', 'stuck on a key']);
  const blocked = items(b);
  assert.deepEqual(blocked.map((i) => i.question), ['stuck on a key']);
  assert.match(blocked[0].answer, /runs\.mjs' tell \S+ --message "<text>"$/);
  runs(b, ['set', id, '--state', 'running'], OFF);
  assert.equal(items(b).length, 0, 'a blocked card leaves when the run is no longer blocked');
});

test('the answer command inbox prints, run verbatim, answers the question in run.json; resolve refuses with the same command', () => {
  const { b, dir } = bridged();
  const [item] = items(b);
  const command = item.answer.replace('<text>', 'B');
  const r = spawnSync('/bin/sh', ['-c', command], { env: deskEnv(b, { ROOKERY_HOME: b.rk }), encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout.trim()], [0, 'Q1 answered']);
  const q = readRec(dir).questions[0];
  assert.deepEqual([q.status, q.answer, q.choice, q.answered_by], ['answered', 'B', 'B', 'user']);
  const refused = rk(b, ['resolve', item.id, '--answer', 'A', '--as', 'user', '--json']).errJson();
  assert.equal(refused.reason, 'bridged_card');
  assert.equal(refused.hint, item.answer);
});

test('inbox lists a person-blocked task, a stuck waiter with its fix commands and an open watcher failure; brief keeps its shape and size', () => {
  const b = newRook();
  const task = rk(b, ['tasks', 'create', 'ci', 'needs a person', '--claim']).out.split('\n')[0];
  assert.equal(rk(b, ['tasks', 'block', task, 'need the staging token']).code, 0);
  const dead = rk(b, ['tasks', 'create', 'ci', 'will fail', '--claim']).out.split('\n')[0];
  rk(b, ['tasks', 'fail', dead, 'broken']);
  const waiter = rk(b, ['tasks', 'create', 'ci', 'waits on the dead one', '--needs', dead]).out.trim();
  mkdirSync(b.rk, { recursive: true, mode: 0o700 });
  const cfg = join(b.rk, 'watchers.json');
  writeFileSync(cfg, JSON.stringify({ watchers: [{ id: 'bad', tail: 'ci/', action: { type: 'exec', argv: ['/nonexistent/program'] } }] }), { mode: 0o600 });
  rk(b, ['post', 'ci/x', 'trigger']);
  assert.equal(rk(b, ['watch', '--once', '--from-start'], { ROOKERY_WATCH_BACKOFF_MS: '0,0,0' }).code, 0);

  const got = items(b);
  assert.deepEqual(got.map((i) => i.type).sort(), ['stuck', 'task', 'watcher']);
  const stuck = got.find((i) => i.type === 'stuck');
  assert.equal(stuck.id, waiter);
  assert.equal(stuck.fix.length, 2);
  assert.match(stuck.fix[0], new RegExp(`tasks needs ${waiter} --none$`));
  assert.match(stuck.fix[1], new RegExp(`tasks cancel ${waiter} "<reason>"$`));
  assert.equal(got.find((i) => i.type === 'task').question, 'need the staging token');

  const brief = rk(b, ['brief', '--json']).json();
  assert.deepEqual(Object.keys(brief), ['actor', 'board', 'repo', 'inbox', 'tasks', 'cards', 'watcherFailures', 'warnings']);
  assert.equal(brief.watcherFailures, 1);
  for (let i = 0; i < 14; i++) rk(b, ['card', 'cards/demo', '--status', 'needs-decision', '--asked', 'a', '--did', 'd', '--question', `Question ${i}?`, '--option', 'A=a', '--option', 'B=b', '--recommendation', 'A', '--repo', b.root]);
  const human = rk(b, ['brief', '--repo', b.root], { ROOKERY_NOW: '2026-01-02T03:04:05Z' });
  assert.ok(human.out.trim().split('\n').length < 60);
  assert.match(human.out, /^warning: ROOKERY_NOW is set to 2026-01-02T03:04:05Z/m);
  assert.doesNotMatch(rk(b, ['brief']).out, /ROOKERY_NOW/);
});

test('with ROOKERY_BOARD set to another board, inbox and brief still list an open bridged question from general', () => {
  const { b, id } = bridged();
  assert.equal(rk(b, ['post', 'side/x', 'make the other board', '--name', 'other', '--ensure']).code, 0);
  const other = { ROOKERY_BOARD: 'other' };
  const listed = items(b, other);
  assert.deepEqual(listed.map((i) => [i.board, i.channel]), [['general', `runs/${id}`]]);
  const brief = rk(b, ['brief', '--json'], other).json();
  assert.deepEqual([brief.board, brief.inbox.map((i) => i.board)], ['other', ['general']]);
});

test('a hostile run or q label prints no runs.mjs command, and only the bridge can change them on a bridged card (B2)', async () => {
  const { b, id } = bridged();
  const [honest] = items(b);
  assert.match(honest.answer, /^node '[^']+runs\.mjs' answer \S+ Q1 --answer "<text>" --by user$/);
  // Another actor cannot relabel the card, set or unset.
  for (const args of [['label', honest.id, 'run=x;touch${IFS}/tmp/pwn;#'], ['label', honest.id, 'q=Q9'], ['label', honest.id, '--unset', 'run']]) {
    const r = as(b, 'claude:abcd1234', [...args, '--json']);
    assert.equal(r.errJson().reason, 'message_not_owned', args.join(' '));
  }
  assert.equal(as(b, 'claude:abcd1234', ['label', honest.id, 'rookery.source=other', '--json']).errJson().reason, 'reserved_label');
  assert.equal(items(b)[0].answer, honest.answer, 'the refused relabels changed nothing');
  // A hostile value that got in anyway (a store written outside rookery) renders as no command at all.
  const { store, close } = await inproc(b);
  try {
    for (const [run, q] of [['x;touch${IFS}/tmp/pwn;#', 'Q1'], [id, 'Q1; id'], [id, 'q1'], ['..', 'Q1'], ['a b', 'Q1']]) {
      store.run('UPDATE messages SET labels = json_set(json_set(labels, \'$.run\', ?), \'$.q\', ?) WHERE id = ?', run, q, honest.id);
      const [bad] = items(b);
      assert.match(bad.answer, /^no command: /, `${run} ${q}`);
      assert.ok(!/runs\.mjs|touch|;/.test(bad.answer.replace(/^no command: [^;]*; read it with /, '')), 'the note carries no label text');
      const hint = as(b, 'user', ['resolve', honest.id, '--answer', 'x', '--json']).errJson();
      assert.equal(hint.reason, 'bridged_card');
      assert.match(hint.hint, /^no command: /);
    }
  } finally { close(); }
});
