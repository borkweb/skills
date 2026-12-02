// test_inbox.mjs — what waits on the user: bridged questions, R8 reconciliation, task and watcher items, brief (C11a-C11c, C19e).
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { env as deskEnv, mkRepo, mkRun, QOPTS, readRec, run as deskRun } from '../desk/testkit.mjs';
import { as, call, INIT, inproc, mcpSession, newRook, rk } from './testkit.mjs';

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

test('no write path lets a non-bridge actor change run or q on a bridged card', async () => {
  // How the paths were found: `grep -n "applyLabels\|UPDATE messages SET labels" lib/*.mjs` lists every writer of a label on an
  // existing message. The callers are bridge.mjs and inbox.mjs (fixed rookery.* values), messages.mjs (delete, label), model.mjs
  // (the expiry sweep and cancel) and tasks.mjs (createTask on an existing root, and the fixed board.task value). The two that take
  // caller labels are `label` and `tasks create <id>`. The loops below also cover every other write verb and write tool, and the
  // last two checks fail when a verb or tool is added without being classified here.
  const { b, id: runA } = bridged();
  const { id: runB } = bridged(b);
  const [card] = items(b).filter((i) => i.answer.includes(` ${runA} Q1 `));
  const other = items(b).find((i) => i.answer.includes(` ${runB} Q1 `));
  assert.ok(card && other, 'two bridged cards');
  const C = card.id;
  const O = other.id;
  const me = 'claude:abcd1234';
  const labelsOf = () => rk(b, ['read', C, '--json']).json().message.labels;
  const original = labelsOf();
  assert.deepEqual([original.run, original.q], [runA, 'Q1']);
  const intact = (what) => {
    const l = labelsOf();
    assert.deepEqual([l.run, l.q, l['rookery.source']], [runA, 'Q1', 'runs'], what);
    assert.ok(items(b).find((i) => i.id === C).answer.includes(` ${runA} Q1 `), `${what}: inbox still answers run A`);
  };
  const lab = ['--label', `run=${runB}`, '--label', 'q=Q1'];

  // CLI: [name, args, the code it must fail with, or null when any outcome is fine as long as run and q are unchanged]
  const cli = [
    ['label set run', ['label', C, `run=${runB}`], 'message_not_owned'],
    ['label set q', ['label', C, 'q=Q9'], 'message_not_owned'],
    ['label set both', ['label', C, `run=${runB}`, 'q=Q2'], 'message_not_owned'],
    ['label unset run', ['label', C, '--unset', 'run'], 'message_not_owned'],
    ['label unset q', ['label', C, '--unset', 'q'], 'message_not_owned'],
    ['label with --if', ['label', C, `run=${runB}`, '--if', `run=${runA}`], 'message_not_owned'],
    ['label with --if-unset', ['label', C, `run=${runB}`, '--if-unset', 'nothing'], 'message_not_owned'],
    ['tasks create from the card with labels', ['tasks', 'create', C, ...lab], 'invalid_card'],
    ['tasks create from the card, claimed', ['tasks', 'create', C, '--claim', ...lab], 'invalid_card'],
    ['tasks create from the card, no labels', ['tasks', 'create', C], 'invalid_card'],
    ['reply with run and q labels', ['reply', C, 'a reply', ...lab], null],
    ['edit', ['edit', C, 'new text'], null],
    ['delete', ['delete', C], null],
    ['react', ['react', C, '+1'], null],
    ['resolve', ['resolve', C, '--answer', 'x'], 'as_required'],
    ['resolve as user', ['resolve', C, '--answer', 'x', '--as', 'user'], 'bridged_card'],
    ['tasks claim', ['tasks', 'claim', C], null],
    ['tasks renew', ['tasks', 'renew', C], null],
    ['tasks release', ['tasks', 'release', C], null],
    ['tasks complete', ['tasks', 'complete', C, 'done', '--run', 'true'], null],
    ['tasks fail', ['tasks', 'fail', C, 'why'], null],
    ['tasks block', ['tasks', 'block', C, 'why'], null],
    ['tasks unblock', ['tasks', 'unblock', C], null],
    ['tasks reopen', ['tasks', 'reopen', C], null],
    ['tasks cancel', ['tasks', 'cancel', C, 'why'], null],
    ['tasks assign', ['tasks', 'assign', C, 'someone'], null],
    ['tasks needs', ['tasks', 'needs', C, O], null],
    ['label as bridge:runs through --as', ['label', C, `run=${runB}`, '--as', 'bridge:runs'], 'invalid_profile'],
    ['tasks create as bridge:runs through --as', ['tasks', 'create', C, ...lab, '--as', 'bridge:runs'], 'invalid_profile'],
  ];
  const exempt = new Set(['post', 'card', 'watch', 'link', 'schemas create', 'tasks create', 'tasks run']);
  for (const [name, args, code] of cli) {
    const r = rk(b, [...args, '--json'], { ROOKERY_PROFILE: me });
    if (code) assert.equal(r.errJson().reason, code, name); else assert.ok(r.code !== undefined, name);
    intact(name);
  }
  const viaProfile = rk(b, ['label', C, `run=${runB}`, '--json'], { ROOKERY_PROFILE: 'bridge:runs' });
  assert.equal(viaProfile.errJson().reason, 'invalid_profile', 'ROOKERY_PROFILE=bridge:runs');
  intact('profile bridge:runs');
  // post and card create new messages; tasks run needs a claimable task and cannot name a message that is not one.
  const { WRITE_VERBS } = await import('./lib/verbs.mjs');
  const covered = new Set(cli.map(([, args]) => (args[0] === 'tasks' ? `tasks ${args[1]}` : args[0])));
  assert.deepEqual([...WRITE_VERBS].filter((v) => !covered.has(v) && !exempt.has(v)), [], 'a write verb that no row above classifies');

  // MCP: every write tool that takes an existing message id, with run and q changes where the tool takes labels.
  const mcp = [
    ['rookery_tasks create from the card', 'rookery_tasks', { op: 'create', root: C, labels: { run: runB, q: 'Q1' } }],
    ['rookery_tasks create, claimed', 'rookery_tasks', { op: 'create', root: C, claim: true, labels: { run: runB } }],
    ['rookery_tasks create as bridge:runs', 'rookery_tasks', { op: 'create', root: C, labels: { run: runB }, as: 'bridge:runs' }],
    ['rookery_post as a reply', 'rookery_post', { re: C, text: 'reply', labels: { run: runB, q: 'Q1' } }],
    ['rookery_post as bridge:runs', 'rookery_post', { re: C, text: 'reply', labels: { run: runB }, as: 'bridge:runs' }],
    ['rookery_resolve', 'rookery_resolve', { id: C, answer: 'x', as: 'user' }],
    ['rookery_tasks claim', 'rookery_tasks', { op: 'claim', id: C }],
    ['rookery_tasks complete', 'rookery_tasks', { op: 'complete', id: C, proof: [{ kind: 'command', command: 'true' }] }],
  ];
  const s = await mcpSession(b, [INIT('probe'), ...mcp.map(([, name, args], i) => call(10 + i, name, args))], { ROOKERY_PROFILE: me });
  mcp.forEach(([name], i) => {
    const r = s.replies.find((x) => x.id === 10 + i);
    assert.ok(r, name);
    if (/create/.test(name)) assert.equal(r.result.isError, true, `${name} is refused`);
    intact(name);
  });
  const { TOOLS } = await import('./lib/tools.mjs');
  const mcpCovered = new Set(mcp.map(([, name]) => name));
  assert.deepEqual(TOOLS.filter((t) => t.write && !mcpCovered.has(t.name)).map((t) => t.name), ['rookery_card'], 'rookery_card always writes a new message; any other write tool must be a row above');
});
