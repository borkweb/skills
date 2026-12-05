// test_waystone_bridge.mjs — the one-way mirror from runs.mjs into waystone through its CLI (waystone-bridge.mjs).
// A stub `waystone` records each call's argv, env and cwd to a log whose path is written into the stub itself (the
// bridge passes only an allowlisted env), and takes its behavior from mode.json beside it.
import assert from 'node:assert';
import test from 'node:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { refOf, runSlug } from './waystone-bridge.mjs';
import { NODE, QOPTS, mkRepo, mkRun, newBox, readRec, recPath, run, writeRec } from './testkit.mjs';

const GOAL = 'ship the thing';
const OPTIONS = JSON.parse(QOPTS);

const STUB = (log, modeFile) => `#!${NODE}
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: a, env: process.env, cwd: process.cwd() }) + '\\n');
let m = {};
try { m = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8')); } catch {}
const fail = (reason) => { process.stderr.write(JSON.stringify({ reason, message: 'stub ' + reason, hint: null, next: [] }) + '\\n'); process.exit(1); };
if (a[0] === 'version') {
  if (m.versionExit) process.exit(m.versionExit);
  if (m.versionHang) setInterval(() => {}, 1000);
  else {
  process.stdout.write(JSON.stringify({ cli: '0.1.0', store: 1, contract: '0.1.0', integration: m.integration ?? '1.0.0' }) + '\\n');
  process.exit(0);
  }
} else {
const close = a[0] === 'card' && a[1] === 'close';
if (m.hang) setInterval(() => {}, 1000);
else if (m.slowMs) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, m.slowMs); process.stdout.write('{"message":{"id":"msg_stub"}}\\n'); }
else if (m.bigOut) process.stdout.write('x'.repeat(3 * 1024 * 1024));
else if (m.selfKill) process.kill(process.pid, 'SIGTERM');
else if (close && m.close) fail(m.close);
else if (!close && m.card) fail(m.card);
else process.stdout.write('{"message":{"id":"msg_stub"}}\\n');
}
`;

// A box with a run (and a repo) plus a stub waystone. `extra` is the env every runs.mjs call gets.
function fresh({ repo = true } = {}) {
  const b = newBox();
  const rk = join(b.root, 'rk');
  mkdirSync(rk);
  b.stub = join(rk, 'waystone');
  b.calls = join(rk, 'calls.log');
  b.mode = join(rk, 'mode.json');
  writeFileSync(b.stub, STUB(b.calls, b.mode));
  chmodSync(b.stub, 0o755);
  b.repo = repo ? mkRepo(b, 'target') : null;
  b.extra = { WAYSTONE_BIN: b.stub, WAYSTONE_HOME: join(b.root, 'rkhome') };
  const made = mkRun(b, { goal: GOAL, extra: repo ? ['--repo', b.repo] : [] });
  return Object.assign(b, made, { channel: `runs/${runSlug(made.id)}` });
}
const rk = (b, args, extra = {}) => run(b, args, { ...b.extra, ...extra });
const mode = (b, m) => writeFileSync(b.mode, JSON.stringify(m));
const logged = (b) => (existsSync(b.calls) ? readFileSync(b.calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const argvs = (b) => logged(b).map((c) => c.argv);
const clear = (b) => writeFileSync(b.calls, '');
const ok = (r) => assert.equal(r.code, 0, `exit ${r.code}: ${r.err}`);
const askQ = (b, q = 'Which one?', rec = 'A', extra = {}) => rk(b, ['ask', b.id, '--question', q, '--options', QOPTS, '--recommendation', rec], extra);

const VERSION = ['version', '--json'];
const TAIL = ['--name', 'general', '--json'];
const RUNL = (b) => ['--run-id', b.id, '--label', `run=${b.id}`];
const card = (b, ref, flags, labels = []) => {
  const meta = ref === 'run' ? ['--label', 'kind=run'] : ['--label', 'kind=question', '--label', `parent-ref=bork-desk:${b.id}:run`];
  return ['card', b.channel, '--source', 'bork-desk', '--source-ref', `${b.id}:${ref}`, '--asked', GOAL, ...flags, ...(b.repo ? ['--repo', b.repo] : []), ...RUNL(b), ...meta, ...labels, ...TAIL];
};
// The run card while the run runs or waits on the user.
const live = (b, did = 'Running', flags = []) => card(b, 'run', ['--status', 'in-progress', '--did', did, ...flags]);
const close = (b, ref, flag, text) => ['card', 'close', '--source', 'bork-desk', '--source-ref', `${b.id}:${ref}`, flag, text, ...TAIL];

test('ask, answer and withdraw map to one question card each, with version checked first in every process', () => {
  const b = fresh();
  ok(askQ(b));
  assert.deepEqual(argvs(b), [VERSION, card(b, 'Q1', ['--status', 'needs-decision', '--did', 'Asked Q1', '--question', 'Which one?', '--options', JSON.stringify(OPTIONS), '--recommendation', 'A']), live(b, 'Waiting on you: Q1')]);
  clear(b);
  ok(rk(b, ['answer', b.id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge']));
  assert.deepEqual(argvs(b), [VERSION, close(b, 'Q1', '--answer', 'A'), live(b)], 'the last answer puts the run card back to Running');
  clear(b);
  ok(askQ(b, 'Another?', 'B'));
  ok(rk(b, ['withdraw', b.id, 'Q2', '--note', 'not needed']));
  ok(askQ(b, 'Third?'));
  ok(rk(b, ['withdraw', b.id, 'Q3']));
  const got = argvs(b);
  assert.deepEqual(got.filter((a) => a[0] === 'version').length, 4, 'one version call in each of the four processes');
  assert.deepEqual(got.filter((a) => a[1] === 'close'), [close(b, 'Q2', '--note', 'Withdrawn: not needed'), close(b, 'Q3', '--note', 'Withdrawn: withdrew Q3')]);
  for (const c of logged(b)) assert.equal(c.cwd, b.dir, 'waystone runs in the run dir');
});

test('set blocked opens the run card, leaving blocked closes it, and done carries proof and the delivery line', () => {
  const b = fresh();
  ok(rk(b, ['set', b.id, '--state', 'blocked', '--summary', 'waiting on CI']));
  ok(rk(b, ['set', b.id, '--note', 'still waiting']));
  ok(rk(b, ['set', b.id, '--summary', 'waiting on CI, again']));
  ok(rk(b, ['set', b.id, '--state', 'running']));
  ok(rk(b, ['set', b.id, '--state', 'done', '--summary', 'shipped', '--delivery', 'PR 1']));
  assert.deepEqual(argvs(b), [
    VERSION, card(b, 'run', ['--status', 'blocked', '--did', 'waiting on CI', '--question', 'waiting on CI']),
    VERSION, close(b, 'run', '--note', 'running again'), live(b),
    VERSION, card(b, 'run', ['--status', 'done', '--did', 'shipped', '--proof-file', recPath(b.dir), '--next', 'PR 1']),
  ], 'a set that changes no state spawns nothing, not even version');
});

test('a blocked card with no summary says so; done uses notes.md when the run dir has one; no repo means no --repo', () => {
  const b = fresh({ repo: false });
  ok(rk(b, ['set', b.id, '--state', 'blocked']));
  ok(rk(b, ['reopen', b.id]));
  writeFileSync(join(b.dir, 'notes.md'), 'notes\n');
  ok(rk(b, ['set', b.id, '--state', 'done']));
  assert.deepEqual(argvs(b), [
    VERSION, card(b, 'run', ['--status', 'blocked', '--did', 'run blocked', '--question', `Run ${b.id} is blocked.`]),
    VERSION, close(b, 'run', '--note', 'running again'), live(b),
    // reopen writes its note into the run summary, and the done card reports the summary.
    VERSION, card(b, 'run', ['--status', 'done', '--did', 'reopened', '--proof-file', join(b.dir, 'notes.md')]),
  ]);
  assert.ok(!argvs(b).flat().includes('--repo'));
  const plain = fresh({ repo: false });
  ok(rk(plain, ['set', plain.id, '--state', 'done']));
  assert.deepEqual(argvs(plain), [VERSION, card(plain, 'run', ['--status', 'done', '--did', 'run done', '--proof-file', recPath(plain.dir)])]);
});

test('set failed writes a failed run card and closes each question still open; an ask from blocked closes the run card', () => {
  const b = fresh();
  ok(rk(b, ['set', b.id, '--state', 'blocked', '--summary', 'stuck']));
  ok(askQ(b));
  ok(askQ(b, 'Two?'));
  ok(rk(b, ['answer', b.id, 'Q1', '--answer', 'free text', '--by', 'user', '--no-nudge']));
  clear(b);
  ok(rk(b, ['set', b.id, '--state', 'failed', '--summary', 'gave up']));
  assert.deepEqual(argvs(b), [VERSION, card(b, 'run', ['--status', 'failed', '--did', 'gave up']), close(b, 'Q2', '--note', 'Run failed')]);
  const all = fresh();
  ok(rk(all, ['set', all.id, '--state', 'blocked']));
  clear(all);
  ok(askQ(all));
  assert.deepEqual(argvs(all).slice(1), [
    card(all, 'Q1', ['--status', 'needs-decision', '--did', 'Asked Q1', '--question', 'Which one?', '--options', JSON.stringify(OPTIONS), '--recommendation', 'A']),
    close(all, 'run', '--note', 'now needs-me'),
    live(all, 'Waiting on you: Q1'),
  ]);
});

test('waystone gets only PATH, HOME, TMPDIR, LANG, LC_ALL and WAYSTONE_HOME, never a profile, board, read-only flag or agent marker', () => {
  const b = fresh();
  const hostile = {
    WAYSTONE_PROFILE: 'someone', WAYSTONE_BOARD: 'other', WAYSTONE_REPO: 'elsewhere', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sid', CODEX_SESSION_ID: 'cid',
    CODEX_HOME: '/x', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TMPDIR: b.root, BORK_RUN_DIR: b.dir, GITHUB_TOKEN: 'secret',
  };
  ok(askQ(b, 'Which one?', 'A', hostile));
  const calls = logged(b);
  assert.equal(calls.length, 3);
  for (const c of calls) {
    const keys = Object.keys(c.env).filter((k) => !['__CF_USER_TEXT_ENCODING', 'PWD', 'SHLVL', '_'].includes(k)).sort();
    assert.deepEqual(keys, ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'WAYSTONE_HOME']);
    assert.equal(c.env.WAYSTONE_HOME, b.extra.WAYSTONE_HOME);
    assert.equal(c.env.HOME, b.home);
  }
  assert.ok(calls[1].argv.includes('general'), 'board general whatever WAYSTONE_BOARD says');
});

// Everything that differs between two boxes by construction: times, the run id and the box paths.
const normal = (b, text) => text.replaceAll(b.root, '<box>').replaceAll(b.id, '<run>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');

test('every bridged command prints the same stdout, stderr, exit code and run record with the bridge on and off', () => {
  const sides = [{ WAYSTONE_BRIDGE: '0' }, {}].map((x) => Object.assign(fresh(), { side: x }));
  const steps = (id) => [
    ['ask', id, '--question', 'Which one?', '--options', QOPTS, '--recommendation', 'A'],
    ['answer', id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge'],
    ['ask', id, '--question', 'Another?', '--options', QOPTS, '--recommendation', 'B'],
    ['withdraw', id, 'Q2', '--note', 'not needed'],
    ['set', id, '--state', 'blocked', '--summary', 'waiting'],
    ['set', id, '--state', 'running'],
    ['set', id, '--state', 'blocked', '--summary', 'again'],
    ['reopen', id],
    ['ask', id, '--question', 'Last?', '--options', QOPTS, '--recommendation', 'A'],
    ['set', id, '--state', 'failed', '--summary', 'gave up', '--delivery', 'nothing'],
  ];
  const results = sides.map((b) => steps(b.id).map((args) => {
    const r = rk(b, args, b.side);
    return { args: args[0], code: r.code, out: normal(b, r.out), err: normal(b, r.err) };
  }));
  assert.deepEqual(results[1], results[0]);
  assert.ok(results[1].every((r) => r.code === 0 && r.err === ''), 'stderr is empty on both sides');
  assert.equal(normal(sides[1], readFileSync(recPath(sides[1].dir), 'utf8')), normal(sides[0], readFileSync(recPath(sides[0].dir), 'utf8')));
  assert.deepEqual(logged(sides[0]), [], 'WAYSTONE_BRIDGE=0 calls nothing');
  assert.equal(argvs(sides[1]).filter((a) => a[0] !== 'version').length, 18, 'and the bridge on did call waystone');
});

test('with no waystone anywhere the bridge is silent and spawns nothing; a waystone on PATH is found; WAYSTONE_BIN wins over PATH', () => {
  const b = fresh();
  const bare = { WAYSTONE_BIN: undefined, PATH: `${b.bin}:/usr/bin:/bin` };
  assert.ok(!existsSync('/usr/bin/waystone') && !existsSync('/bin/waystone') && !existsSync(join(b.bin, 'waystone')));
  const r = askQ(b, 'q?', 'A', bare);
  assert.deepEqual([r.code, r.out, r.err], [0, 'Q1\n', '']);
  assert.deepEqual(logged(b), []);
  // A relative PATH entry never counts, even when it holds a waystone.
  const rel = run(b, ['withdraw', b.id, 'Q1'], { ...bare, PATH: `rk:${b.bin}:/usr/bin:/bin` }, { cwd: b.root });
  assert.deepEqual([rel.code, rel.err], [0, '']);
  assert.deepEqual(logged(b), []);
  const found = askQ(b, 'q2?', 'A', { WAYSTONE_BIN: undefined, PATH: `${join(b.root, 'rk')}:${b.bin}:/usr/bin:/bin` });
  assert.deepEqual([found.code, found.err], [0, '']);
  assert.equal(argvs(b).length, 3, 'the waystone on PATH got version, the question card and the run card');
  clear(b);
  const missing = rk(b, ['withdraw', b.id, 'Q2'], { WAYSTONE_BIN: join(b.root, 'nowhere'), PATH: `${join(b.root, 'rk')}:${b.bin}:/usr/bin:/bin` });
  assert.deepEqual([missing.code, missing.err], [0, '']);
  assert.deepEqual(logged(b), [], 'a WAYSTONE_BIN that is not there means no waystone, with no PATH fallback');
});

test('a waystone failure prints one stderr line and keeps stdout, the exit code and the run record; a close with no card is silent', () => {
  const b = fresh();
  mode(b, { card: 'invalid_card' });
  const r = askQ(b);
  assert.deepEqual([r.code, r.out], [0, 'Q1\n']);
  assert.equal(r.err, 'waystone bridge: waystone card: invalid_card: stub invalid_card\n');
  assert.equal(readRec(b.dir).questions[0].status, 'open');
  mode(b, { close: 'message_not_found' });
  const answered = rk(b, ['answer', b.id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge']);
  assert.deepEqual([answered.code, answered.out, answered.err], [0, 'Q1 answered\n', '']);
  mode(b, { close: 'store_unwritable' });
  ok(askQ(b));
  const w = rk(b, ['withdraw', b.id, 'Q2']);
  assert.deepEqual([w.code, w.out, w.err], [0, 'Q2 withdrawn\n', 'waystone bridge: waystone card close: store_unwritable: stub store_unwritable\n']);
  // The first failure stops the rest: set failed with an open question makes one card call, not two.
  mode(b, { card: 'invalid_card' });
  ok(askQ(b));
  clear(b);
  const f = rk(b, ['set', b.id, '--state', 'failed']);
  assert.deepEqual([f.code, f.out, f.err.split('\n').length], [0, `${b.id} failed\n`, 2]);
  assert.deepEqual(argvs(b).map((a) => a[1]), ['--json', b.channel]);
});

test('a waystone that hangs is killed after the timeout with one stderr line and the same exit code', () => {
  const b = fresh();
  mode(b, { hang: true });
  const t0 = Date.now();
  const r = askQ(b);
  const took = Date.now() - t0;
  assert.deepEqual([r.code, r.out, r.err], [0, 'Q1\n', "waystone bridge: waystone card timed out: the bridge's 3 s limit ran out\n"]);
  assert.ok(took < 10_000, `took ${took} ms`);
  assert.equal(readRec(b.dir).state, 'needs-me');
});

test('one 3 s limit covers all the calls of one command: slow calls stop with one line, not 3 s each', () => {
  const b = fresh();
  for (const q of ['One?', 'Two?', 'Three?']) ok(askQ(b, q));
  mode(b, { slowMs: 2000 });
  clear(b);
  const t0 = Date.now();
  const f = rk(b, ['set', b.id, '--state', 'failed']);
  const took = Date.now() - t0;
  assert.deepEqual([f.code, f.out], [0, `${b.id} failed\n`]);
  // Which call runs out of time depends on the machine's load; there is exactly one line either way.
  assert.match(f.err, /^waystone bridge: waystone card( close)? timed out: the bridge's 3 s limit ran out\n$/);
  assert.ok(took < 5_000, `took ${took} ms; four calls at 2 s each would take 8 s`);
  assert.equal(readRec(b.dir).state, 'failed');
});

test('the version check counts against the same 3 s limit, and a timed-out check is tried again by the next command', () => {
  const b = fresh();
  mode(b, { versionHang: true });
  const t0 = Date.now();
  const r = askQ(b);
  assert.ok(Date.now() - t0 < 6_000, `took ${Date.now() - t0} ms`);
  assert.deepEqual([r.code, r.out, r.err], [0, 'Q1\n', "waystone bridge: waystone version timed out: the bridge's 3 s limit ran out\n"]);
  assert.deepEqual(argvs(b), [VERSION], 'no card call after the check ran out of time');
  mode(b, {});
  clear(b);
  ok(askQ(b, 'Again?'));
  assert.deepEqual(argvs(b)[0], VERSION);
  assert.equal(argvs(b).length, 3);
});

test('only a timeout says timed out: output too large and a signal death name their own cause', () => {
  const b = fresh();
  mode(b, { bigOut: true });
  const big = askQ(b);
  assert.deepEqual([big.code, big.out, big.err], [0, 'Q1\n', 'waystone bridge: waystone card failed: ENOBUFS\n']);
  mode(b, { selfKill: true });
  const killed = askQ(b, 'Again?');
  assert.deepEqual([killed.code, killed.out, killed.err], [0, 'Q2\n', 'waystone bridge: waystone card was killed by SIGTERM\n']);
});

test('an incompatible or unreadable integration version prints one line once and calls nothing else', () => {
  const b = fresh();
  mode(b, { integration: '2.0.0' });
  const r = askQ(b);
  assert.deepEqual([r.code, r.out, r.err], [0, 'Q1\n', 'waystone bridge: waystone integration 2.0.0 is not supported; need 1.x\n']);
  assert.deepEqual(argvs(b), [VERSION]);
  clear(b);
  mode(b, { integration: '0.9.0' });
  ok(askQ(b, 'Next?'));
  clear(b);
  mode(b, { versionExit: 3 });
  const v = rk(b, ['set', b.id, '--state', 'failed']);
  assert.deepEqual([v.code, v.err], [0, 'waystone bridge: waystone version exited 3\n']);
  assert.deepEqual(argvs(b), [VERSION]);
});

test('a failing runs.mjs command never reaches the bridge; WAYSTONE_BRIDGE=0 and WAYSTONE_READONLY call nothing', () => {
  const b = fresh();
  const bad = rk(b, ['ask', b.id, '--question', 'q?', '--options', '[]', '--recommendation', 'A']);
  assert.equal(bad.code, 1);
  assert.ok(!/waystone bridge/.test(bad.err));
  const refused = rk(b, ['set', b.id, '--state', 'needs-me']);
  assert.equal(refused.code, 1);
  assert.deepEqual(logged(b), []);
  for (const extra of [{ WAYSTONE_BRIDGE: '0' }, { WAYSTONE_READONLY: '1' }]) {
    const r = askQ(b, 'q?', 'A', extra);
    assert.deepEqual([r.code, r.err], [0, '']);
  }
  assert.deepEqual(logged(b), []);
  ok(askQ(b, 'q?', 'A', { WAYSTONE_READONLY: '0' }));
  assert.equal(logged(b).length, 3, 'WAYSTONE_READONLY=0 is not read-only');
});

test('start exports WAYSTONE_HOME, WAYSTONE_BRIDGE and WAYSTONE_BIN into launch.sh only when they are set', () => {
  const b = fresh();
  const start = (extra) => {
    const r = run(b, ['start', '--repo', b.repo, '--goal', 'g'], extra);
    assert.equal(r.code, 0, r.err);
    return readFileSync(join(b.runs, r.out.split('\n')[0], 'launch.sh'), 'utf8');
  };
  const set = start({ WAYSTONE_HOME: '/rk home', WAYSTONE_BRIDGE: '0', WAYSTONE_BIN: b.stub, WAYSTONE_ROOT: '/old', WAYSTONE_PROFILE: 'p' });
  assert.match(set, /^export WAYSTONE_HOME='\/rk home'$/m);
  assert.match(set, /^export WAYSTONE_BRIDGE='0'$/m);
  assert.match(set, new RegExp(`^export WAYSTONE_BIN='${b.stub}'$`, 'm'));
  assert.doesNotMatch(set, /WAYSTONE_(ROOT|PROFILE)/);
  assert.doesNotMatch(start({ WAYSTONE_BIN: undefined }), /WAYSTONE_/);
});

test('tell still exits 3 on a failed delivery with the bridge on, and closes the blocked run card it reopened', () => {
  const b = fresh();
  ok(rk(b, ['set', b.id, '--state', 'blocked', '--summary', 'stuck']));
  writeRec(b.dir, { architect: { harness: 'claude', session_id: null, frontend: 'herdr', tab: 'w9:t7', pane: 'w9:p7' } });
  clear(b);
  const r = rk(b, ['tell', b.id, '--message', 'more'], { HERDR_STUB_AGENTS: 'w9:p7', HERDR_STUB_MODE: 'prompt-live-blocked' });
  assert.deepEqual([r.code, r.out, r.err], [3, 'M1 recorded, not delivered (agent_blocked)\n', '']);
  assert.deepEqual(argvs(b), [VERSION, close(b, 'run', '--note', 'running again'), live(b)]);
});

test('a long run id gives a valid channel segment and a source ref within 128 characters that stays unique', () => {
  const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
  const REF = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
  for (const id of ['a'.repeat(100), `${'a'.repeat(63)}-${'b'.repeat(20)}`, '2026-12-01-Fix-the-Thing', '---', 'short-id']) assert.match(runSlug(id), SEGMENT, id);
  assert.equal(runSlug(`${'a'.repeat(63)}-${'b'.repeat(20)}`), 'a'.repeat(63));
  assert.equal(runSlug('---'), 'run');
  assert.equal(refOf('2026-12-02-job-ab12', 'Q3'), '2026-12-02-job-ab12:Q3');
  const long = 'x'.repeat(200);
  for (const part of ['Q1', 'Q12', 'run']) assert.match(refOf(long, part), REF);
  assert.notEqual(refOf(`${long}a`, 'Q1'), refOf(`${long}b`, 'Q1'));
  assert.ok(refOf(long, 'Q1').endsWith(':Q1'));
});

test('init and resume write the running run card with the holder\'s harness and session; resume self-heals open questions', () => {
  const b = fresh();
  const sid = { CLAUDE_CODE_SESSION_ID: 'eb028893-bbfc-4c3c-9668-a08e5ee4b268' };
  const made = run(b, ['init', '--goal', GOAL, '--slug', 'two', '--repo', b.repo], { ...b.extra, ...sid });
  ok(made);
  const two = { ...b, dir: made.out.trim(), id: made.out.trim().split('/').pop() };
  two.channel = `runs/${runSlug(two.id)}`;
  const bind = ['--label', 'harness=claude', '--label', 'session=claude:eb028893'];
  assert.deepEqual(argvs(b), [VERSION, card(two, 'run', ['--status', 'in-progress', '--did', 'Running'], bind)]);
  ok(rk(two, ['ask', two.id, '--question', 'Which one?', '--options', QOPTS, '--recommendation', 'A'], { WAYSTONE_BRIDGE: '0' }));
  clear(b);
  const res = rk(two, ['resume', '--goal', GOAL, '--candidate', two.dir], { CODEX_SESSION_ID: 'abcdef1234567' });
  ok(res);
  assert.deepEqual(argvs(b), [
    VERSION,
    card(two, 'Q1', ['--status', 'needs-decision', '--did', 'Asked Q1', '--question', 'Which one?', '--options', JSON.stringify(OPTIONS), '--recommendation', 'A']),
    card(two, 'run', ['--status', 'in-progress', '--did', 'Waiting on you: Q1'], ['--label', 'harness=codex', '--label', 'session=codex:abcdef12']),
  ], 'a question asked with the bridge off reaches waystone on the next resume');
  clear(b);
  const resAgy = rk(two, ['resume', '--goal', GOAL, '--candidate', two.dir], { ANTIGRAVITY_CONVERSATION_ID: '13756602-168b-4db0-be01-e9c1a5c3e117' });
  ok(resAgy);
  assert.deepEqual(argvs(b), [
    VERSION,
    card(two, 'Q1', ['--status', 'needs-decision', '--did', 'Asked Q1', '--question', 'Which one?', '--options', JSON.stringify(OPTIONS), '--recommendation', 'A']),
    card(two, 'run', ['--status', 'in-progress', '--did', 'Waiting on you: Q1'], ['--label', 'harness=agy', '--label', 'session=agy:13756602']),
  ], 'Antigravity conversation id binds harness=agy and session=agy:<first 8>');
  clear(b);
  ok(rk(two, ['answer', two.id, 'Q1', '--answer', 'A', '--by', 'user', '--no-nudge'], sid));
  assert.ok(!argvs(b).flat().some((a) => /^(session|harness)=/.test(a)), 'only init and resume say who holds the run');
});

test('mirror writes each run as it is now, a second pass writes the same calls, and --dry-run spawns nothing', () => {
  const b = fresh();
  ok(rk(b, ['ask', b.id, '--question', 'Which one?', '--options', QOPTS, '--recommendation', 'A'], { WAYSTONE_BRIDGE: '0' }));
  const dry = rk(b, ['mirror', b.id, '--dry-run']);
  ok(dry);
  assert.deepEqual(logged(b), []);
  assert.match(dry.out, new RegExp(`^${b.id}  needs-me  would write 2\n1 run\\(s\\), 2 card\\(s\\) \\(dry run\\)\n$`));
  const first = rk(b, ['mirror', b.id]);
  ok(first);
  const once = argvs(b);
  assert.deepEqual(once, [
    VERSION,
    card(b, 'Q1', ['--status', 'needs-decision', '--did', 'Asked Q1', '--question', 'Which one?', '--options', JSON.stringify(OPTIONS), '--recommendation', 'A']),
    live(b, 'Waiting on you: Q1'),
  ]);
  clear(b);
  ok(rk(b, ['mirror', '--all']));
  assert.deepEqual(argvs(b), once, 'the same source refs, so waystone updates the cards in place');
  for (const extra of [{ WAYSTONE_BRIDGE: '0' }, { WAYSTONE_READONLY: '1' }, { WAYSTONE_BIN: join(b.root, 'nowhere') }]) {
    const r = rk(b, ['mirror', b.id], extra);
    assert.equal(r.code, 1, JSON.stringify(extra));
    assert.match(r.err, /^runs: mirror (refused|needs waystone)/);
  }
  mode(b, { card: 'invalid_card' });
  const bad = rk(b, ['mirror', b.id]);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /failed: waystone card: invalid_card/);
});

test('mirror closes the cards of a failed run\'s open questions instead of putting them back in the inbox', () => {
  const b = fresh();
  ok(askQ(b));
  ok(rk(b, ['set', b.id, '--state', 'failed', '--summary', 'gave up']));
  clear(b);
  ok(rk(b, ['mirror', b.id]));
  assert.deepEqual(argvs(b), [VERSION, close(b, 'Q1', '--note', 'Run failed'), card(b, 'run', ['--status', 'failed', '--did', 'gave up'])]);
});

test('runs.mjs stage records stages in run.json and mirrors stage label to waystone', () => {
  const b = fresh();
  clear(b);
  ok(rk(b, ['stage', b.id, 'build', '--note', 'implementing slice 1']));
  const rec = readRec(b.dir);
  assert.equal(rec.stage, 'build');
  assert.equal(rec.stages.length, 1);
  assert.equal(rec.stages[0].stage, 'build');
  assert.deepEqual(argvs(b), [VERSION, card(b, 'run', ['--status', 'in-progress', '--did', 'Running'], ['--label', 'stage=build'])]);
});
