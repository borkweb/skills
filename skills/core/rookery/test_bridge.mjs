// test_bridge.mjs — the one-way mirror from the real runs.mjs into rookery (C10, C19c, C19d).
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { env as deskEnv, mkRepo, mkRun, QOPTS, readRec, RUNS, run as deskRun } from '../desk/testkit.mjs';
import { runSlug } from './lib/bridge.mjs';
import { newRook, NODE, rk } from './testkit.mjs';

const runs = (b, args, extra = {}) => deskRun(b, args, { ROOKERY_HOME: b.rk, ...extra });
const board = (b, args) => rk(b, args, { ROOKERY_PROFILE: 'tester' });
const ask = (b, id, q = 'Which one?') => runs(b, ['ask', id, '--question', q, '--options', QOPTS, '--recommendation', 'A']);
// Cards of a channel, oldest first, each with its replies.
const card = (b, channel) => board(b, ['read', channel, '--json']).json().threads.reverse().map((t) => {
  const full = board(b, ['read', t.message.id, '--json']).json();
  return { message: full.message, replies: full.replies };
});

function fresh({ repo = true, goal = 'ship the thing' } = {}) {
  const b = newRook();
  const r = repo ? mkRepo(b, 'target') : null;
  const made = mkRun(b, { goal, slug: 'job', extra: repo ? ['--repo', r] : [], env: { ROOKERY_BRIDGE: '0' } });
  return { b, repo: r, ...made, channel: `runs/${made.id}` };
}

test('ask, answer and withdraw mirror to one card each, with the answer command in the inbox and the run untouched', () => {
  const { b, id, channel } = fresh();
  const a = ask(b, id);
  assert.deepEqual([a.code, a.out.trim(), a.err], [0, 'Q1', '']);
  const [t] = card(b, channel);
  const m = t.message;
  assert.equal(m.by, 'bridge:runs');
  assert.deepEqual([m.labels['rookery.source'], m.labels.run, m.labels.q, m.labels.repo, m.labels['rookery.inbox'], m.labels['rookery.status']], ['runs', id, 'Q1', 'target', 'open', 'needs-decision']);
  const data = m.blocks[0].data;
  assert.deepEqual([data.asked, data.did, data.ask.question, data.ask.recommendation, data.ask.options.map((o) => o.label)], ['ship the thing', 'Asked Q1', 'Which one?', 'A', ['A', 'B']]);
  const item = board(b, ['inbox', '--json']).json().items[0];
  assert.match(item.answer, new RegExp(`runs\\.mjs' answer ${id} Q1 --answer "<text>" --by user$`));
  assert.equal(board(b, ['resolve', m.id, '--answer', 'A', '--as', 'user', '--json']).errJson().reason, 'bridged_card');

  const ans = runs(b, ['answer', id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge']);
  assert.deepEqual([ans.code, ans.out.trim(), ans.err], [0, 'Q1 answered', '']);
  const after = card(b, channel)[0];
  assert.equal(after.message.labels['rookery.inbox'], 'done');
  assert.equal(after.replies[0].text, 'Answered by user: A');
  assert.equal(board(b, ['inbox', '--json']).json().items.length, 0);

  assert.equal(ask(b, id, 'Another?').out.trim(), 'Q2');
  assert.equal(runs(b, ['withdraw', id, 'Q2', '--note', 'no longer needed']).code, 0);
  const q2 = card(b, channel).find((x) => x.message.labels.q === 'Q2');
  assert.deepEqual([q2.message.labels['rookery.inbox'], q2.replies[0].text], ['done', 'Withdrawn: no longer needed']);
  assert.equal(readRec(join(b.runs, id)).questions[1].status, 'withdrawn', 'runs.mjs stays the source of truth');
});

test('set done, blocked and failed mirror once each; a blocked card without a summary says so; a set that signals nothing writes nothing', () => {
  const { b, id, channel } = fresh();
  const dir = join(b.runs, id);
  const first = runs(b, ['set', id, '--state', 'blocked']);
  assert.deepEqual([first.code, first.err], [0, ''], 'a blocked card with no summary prints nothing on stderr');
  assert.equal(runs(b, ['set', id, '--state', 'blocked']).code, 0);
  assert.equal(card(b, channel).length, 1, 'a second set to the same state writes no second card');
  let blocked = card(b, channel)[0].message;
  assert.deepEqual([blocked.labels['rookery.status'], blocked.labels['rookery.inbox'], blocked.blocks[0].data.ask.question], ['blocked', 'open', `Run ${id} is blocked.`]);
  assert.equal(runs(b, ['set', id, '--state', 'running']).code, 0);
  assert.equal(card(b, channel).length, 1, 'going back to running mirrors nothing');
  runs(b, ['set', id, '--state', 'blocked', '--summary', 'waiting on a key']);
  blocked = card(b, channel).at(-1).message;
  assert.equal(blocked.blocks[0].data.ask.question, 'waiting on a key');
  assert.equal(board(b, ['inbox', '--json']).json().items.filter((i) => i.channel === channel).length, 2);
  runs(b, ['set', id, '--state', 'running']);
  assert.equal(board(b, ['inbox', '--json']).json().items.filter((i) => i.channel === channel).length, 0, 'R8: a run that is no longer blocked closes its blocked cards');

  writeFileSync(join(dir, 'notes.md'), 'run notes\n');
  assert.equal(runs(b, ['set', id, '--state', 'done', '--summary', 'shipped', '--delivery', 'PR #5']).code, 0);
  const done = card(b, channel).at(-1).message;
  const d = done.blocks[0].data;
  assert.deepEqual([d.status, d.did, d.next, d.proof[0].kind, d.proof[0].file.name, done.labels['rookery.inbox']], ['done', 'shipped', 'PR #5', 'file', 'notes.md', undefined]);

  const f = fresh();
  runs(f.b, ['set', f.id, '--state', 'failed', '--summary', 'tests red']);
  const failed = card(f.b, f.channel)[0].message.blocks[0].data;
  assert.deepEqual([failed.status, failed.did, failed.ask], ['failed', 'tests red', undefined]);

  const g = fresh();
  runs(g.b, ['set', g.id, '--state', 'done', '--summary', 'no notes file']);
  assert.equal(card(g.b, g.channel)[0].message.blocks[0].data.proof[0].file.name, 'run.json', 'run.json stands in when notes.md is missing');
  assert.equal(runs(g.b, ['set', g.id, '--note', 'late note']).code, 1, 'a finished run refuses the set, and nothing is mirrored');
  assert.equal(card(g.b, g.channel).length, 1);
});

test('a run with no repo still gets its card, without a repo label; answering a question that has no card does nothing', () => {
  const { b, id, channel } = fresh({ repo: false });
  const asked = ask(b, id);
  assert.deepEqual([asked.code, asked.err], [0, '']);
  assert.equal(card(b, channel)[0].message.labels.repo, undefined);
  assert.equal(board(b, ['inbox', '--json']).json().items.length, 1);

  const off = fresh();
  assert.equal(runs(off.b, ['ask', off.id, '--question', 'q?', '--options', QOPTS, '--recommendation', 'A'], { ROOKERY_BRIDGE: '0' }).code, 0);
  const ans = runs(off.b, ['answer', off.id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge']);
  assert.deepEqual([ans.code, ans.err], [0, '']);
  assert.equal(existsSync(off.b.rk), false, 'a bridge that is off, and an answer with no card, never create the store');
});

test('the bridge writes board general whatever ROOKERY_BOARD says, and ROOKERY_BRIDGE=0 turns it off', () => {
  const { b, id } = fresh();
  assert.equal(ask(b, id).code, 0);
  runs(b, ['withdraw', id, 'Q1']);
  assert.equal(runs(b, ['ask', id, '--question', 'q2?', '--options', QOPTS, '--recommendation', 'A'], { ROOKERY_BOARD: 'other', ROOKERY_BRIDGE: '0' }).code, 0);
  assert.equal(runs(b, ['ask', id, '--question', 'q3?', '--options', QOPTS, '--recommendation', 'A'], { ROOKERY_BOARD: 'other', ROOKERY_PROFILE: 'someone-else', CLAUDECODE: '1' }).code, 0);
  assert.deepEqual(readdirSync(b.rk).filter((f) => f.endsWith('.db')), ['general.db']);
  const cards = card(b, `runs/${id}`);
  assert.deepEqual(cards.map((t) => t.message.labels.q).sort(), ['Q1', 'Q3']);
  assert.deepEqual(cards.map((t) => t.message.by), ['bridge:runs', 'bridge:runs'], 'not the profile or the agent marker');
});

test('start exports ROOKERY_HOME and ROOKERY_BRIDGE into launch.sh only when they are set', () => {
  const b = newRook();
  const repo = mkRepo(b, 'target');
  const start = (extra) => { const r = deskRun(b, ['start', '--repo', repo, '--goal', 'g'], extra); return readFileSync(join(b.runs, r.out.split('\n')[0], 'launch.sh'), 'utf8'); };
  const set = start({ ROOKERY_HOME: b.rk, ROOKERY_BRIDGE: '0' });
  assert.match(set, new RegExp(`^export ROOKERY_HOME='${b.rk}'$`, 'm'));
  assert.match(set, /^export ROOKERY_BRIDGE='0'$/m);
  assert.doesNotMatch(start({}), /ROOKERY_/);
});

test('with the bridge broken, runs.mjs keeps its stdout and exit code and adds exactly one stderr line', () => {
  const base = fresh();
  const plain = (x) => spawnSync(NODE, [RUNS, 'ask', x.id, '--question', 'q?', '--options', QOPTS, '--recommendation', 'A'], { env: deskEnv(x.b, { ROOKERY_HOME: x.b.rk, ROOKERY_BRIDGE: '0' }), encoding: 'utf8' });
  const want = plain(base);
  assert.deepEqual([want.status, want.stdout, want.stderr], [0, 'Q1\n', '']);

  const cases = {
    'a missing module': (x) => { const dir = join(x.b.root, 'lonely'); mkdirSync(dir); copyFileSync(RUNS, join(dir, 'runs.mjs')); return [join(dir, 'runs.mjs')]; },
    'a Node without node:sqlite': () => ['--no-experimental-sqlite', RUNS],
    'an unwritable store': (x) => { mkdirSync(x.b.rk, { recursive: true }); const f = join(x.b.rk, 'general.db'); writeFileSync(f, ''); chmodSync(f, 0o000); return [RUNS]; },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const x = fresh();
    const args = setup(x);
    const r = spawnSync(NODE, [...args, 'ask', x.id, '--question', 'q?', '--options', QOPTS, '--recommendation', 'A'], { env: deskEnv(x.b, { ROOKERY_HOME: x.b.rk }), encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [0, 'Q1\n'], name);
    assert.match(r.stderr, /^rookery bridge: [^\n]+\n$/, name);
    if (name === 'a Node without node:sqlite') assert.match(r.stderr, /sqlite_unavailable/);
    assert.equal(readRec(join(x.b.runs, x.id)).questions[0].status, 'open', name);
  }
});

test('the bridge with a missing module prints one stderr line and keeps the exit code', () => {
  const x = fresh();
  const dir = join(x.b.root, 'copy');
  mkdirSync(dir);
  copyFileSync(RUNS, join(dir, 'runs.mjs'));
  const asked = spawnSync(NODE, [join(dir, 'runs.mjs'), 'ask', x.id, '--question', 'q?', '--options', QOPTS, '--recommendation', 'A'], { env: deskEnv(x.b, { ROOKERY_HOME: x.b.rk }), encoding: 'utf8' });
  assert.deepEqual([asked.status, asked.stdout, asked.stderr], [0, 'Q1\n', 'rookery bridge: module not found\n']);
  const failing = spawnSync(NODE, [join(dir, 'runs.mjs'), 'ask', x.id, '--question', 'q?', '--options', '[]', '--recommendation', 'A'], { env: deskEnv(x.b, { ROOKERY_HOME: x.b.rk }), encoding: 'utf8' });
  assert.equal(failing.status, 1, 'a command that fails keeps its own failure and never reaches the bridge');
  assert.ok(!/rookery bridge/.test(failing.stderr));
});

test('a locked store gives up after about a second with one stderr line and the run still changes', () => {
  const x = fresh();
  board(x.b, ['post', 'seed/x', 'create the store']);
  const db = new DatabaseSync(join(x.b.rk, 'general.db'));
  db.exec('BEGIN IMMEDIATE');
  const t0 = Date.now();
  const r = spawnSync(NODE, [RUNS, 'ask', x.id, '--question', 'q?', '--options', QOPTS, '--recommendation', 'A'], { env: deskEnv(x.b, { ROOKERY_HOME: x.b.rk }), encoding: 'utf8' });
  const took = Date.now() - t0;
  db.exec('ROLLBACK');
  db.close();
  assert.deepEqual([r.status, r.stdout], [0, 'Q1\n']);
  assert.match(r.stderr, /^rookery bridge: [^\n]+\n$/);
  assert.ok(took < 5000, `the bridge waited ${took} ms`);
  assert.equal(readRec(join(x.b.runs, x.id)).state, 'needs-me');
});

// Everything in a run record that differs between two boxes by construction: times, the run id and the box paths.
const normal = (b, id, text) => text.replaceAll(b.root, '<box>').replaceAll(id, '<run>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');

test('every bridged command prints the same stdout, stderr, exit code and run record with the bridge on and off', () => {
  const sides = [{ ROOKERY_BRIDGE: '0' }, {}].map((extra) => ({ extra, ...fresh() }));
  const steps = (id) => [
    ['ask', id, '--question', 'Which one?', '--options', QOPTS, '--recommendation', 'A'],
    ['answer', id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge'],
    ['ask', id, '--question', 'Another?', '--options', QOPTS, '--recommendation', 'B'],
    ['withdraw', id, 'Q2', '--note', 'not needed'],
    ['set', id, '--state', 'blocked', '--summary', 'waiting'],
    ['set', id, '--state', 'running'],
    ['set', id, '--state', 'done', '--summary', 'shipped', '--delivery', 'PR 1'],
  ];
  const results = sides.map((x) => steps(x.id).map((args) => { const r = runs(x.b, args, x.extra); return { args: args[0], code: r.code, out: normal(x.b, x.id, r.out), err: normal(x.b, x.id, r.err) }; }));
  assert.deepEqual(results[1], results[0]);
  assert.ok(results[1].every((r) => r.code === 0 && r.err === ''), 'no nudge applies, so stderr is empty on both sides');
  const records = sides.map((x) => normal(x.b, x.id, readFileSync(join(x.b.runs, x.id, 'run.json'), 'utf8')));
  assert.equal(records[1], records[0]);
  assert.equal(card(sides[1].b, sides[1].channel).length, 4, 'and the bridge did write: the two ask cards, the blocked card and the done card');
  assert.equal(existsSync(sides[0].b.rk), false, 'the bridge-off side created no store');
});

test('tell still exits 3 on a failed delivery with the bridge on', () => {
  const x = fresh();
  writeFileSync(join(x.b.runs, x.id, 'run.json'), JSON.stringify({ ...readRec(join(x.b.runs, x.id)), architect: { harness: 'claude', session_id: null, frontend: 'herdr', tab: 'w9:t7', pane: 'w9:p7' } }, null, 2));
  const r = runs(x.b, ['tell', x.id, '--message', 'more'], { HERDR_STUB_AGENTS: 'w9:p7', HERDR_STUB_MODE: 'prompt-live-blocked' });
  assert.deepEqual([r.code, r.out], [3, 'M1 recorded, not delivered (agent_blocked)\n']);
});

test('a run id over 64 characters becomes a valid channel segment, never one ending in an ellipsis or a dash (N7)', () => {
  const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
  const cases = ['a'.repeat(100), `${'a'.repeat(63)}-${'b'.repeat(20)}`, `${'a'.repeat(62)}..${'b'.repeat(20)}`, '2026-12-01-Fix the Thing', '---', 'short-id'];
  for (const id of cases) {
    const slug = runSlug(id);
    assert.match(slug, SEGMENT, id);
    assert.ok(!slug.includes('…'), id);
  }
  assert.equal(runSlug(`${'a'.repeat(63)}-${'b'.repeat(20)}`), 'a'.repeat(63));
  assert.equal(runSlug('short-id'), 'short-id');
  assert.equal(runSlug('---'), 'run');
});
