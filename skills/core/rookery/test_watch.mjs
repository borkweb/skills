// test_watch.mjs — watchers: template safety, config refusals, herdr failure shapes, retries, exec environment, --check, the runner lease.
import assert from 'node:assert';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { barePath, calls, mkRepo, readRec } from '../desk/testkit.mjs';
import { newRook, NODE, rk, rkAsync, sleep } from './testkit.mjs';

const BACKOFF = { ROOKERY_WATCH_BACKOFF_MS: '0,0,0' };
const herdrWatcher = (over = {}, action = {}) => ({ id: 'ci-failed', tail: 'ci/', types: ['message.posted'], action: { type: 'herdr', pane: 'w1:p2', text: 'rookery {{event.type}} {{message.id}} in {{message.channel}}', ...action }, ...over });
function config(b, watchers, mode = 0o600) {
  mkdirSync(b.rk, { recursive: true, mode: 0o700 });
  const file = join(b.rk, 'watchers.json');
  writeFileSync(file, JSON.stringify({ watchers }), { mode });
  chmodSync(file, mode);
  return file;
}
const watchOnce = (b, extra = {}, args = []) => rk(b, ['watch', '--once', '--from-start', '--json', ...args], { ...BACKOFF, ...extra });
const types = (b) => rk(b, ['events', '--json']).json().events.map((e) => e.type);
const prompts = (b) => calls(b).filter((c) => c[0] === 'agent' && c[1] === 'prompt');

test('a label value outside the charset renders as a dash', () => {
  const b = newRook();
  const repo = mkRepo(b);
  config(b, [
    herdrWatcher({}, { text: 'rookery {{message.id}} state {{labels.state}}' }),
    { id: 'desk', tail: 'ci/', action: { type: 'desk-start', repo, goal: 'investigate {{message.id}} state {{labels.state}}' } },
  ]);
  const hostile = 'Not Safe MARKERLABEL';
  assert.equal(rk(b, ['schemas', 'create', 'note@1', '--file', '-'], {}, { input: '{"type":"object"}' }).code, 0);
  const posts = [
    rk(b, ['post', 'ci/a', 'MARKERTEXT in the message', '--label', `state=${hostile}`, '--json']).json().message.id,
    rk(b, ['post', 'ci/a', '{"k":"MARKERBLOCK"}', '--schema', 'note@1', '--label', 'state=failure', '--json']).json().message.id,
    rk(b, ['post', 'ci/a', 'no label at all', '--json']).json().message.id,
  ];
  const desk = { HERDR_ENV: '1', HERDR_PANE_ID: 'tw:p1', HERDR_WORKSPACE_ID: 'tw' };
  const r = watchOnce(b, desk);
  assert.equal(r.code, 0, r.err);
  const lines = prompts(b).map((c) => c[3]);
  assert.deepEqual(lines, [`rookery ${posts[0]} state -`, `rookery ${posts[1]} state failure`, `rookery ${posts[2]} state -`]);
  assert.equal(r.err.split('\n').filter((l) => l.startsWith('rookery watch:')).length, 4, 'one stderr line for each dash, for both watchers');
  const everything = readFileSync(b.log, 'utf8') + readdirSync(b.runs).map((d) => readFileSync(join(b.runs, d, 'run.json'), 'utf8')).join('');
  assert.ok(!/MARKER/.test(everything), 'no message text, block data or hostile label reached herdr or a goal');
  const goals = readdirSync(b.runs).map((d) => readRec(join(b.runs, d)).goal).sort();
  assert.deepEqual(goals, [`investigate ${posts[0]} state -`, `investigate ${posts[1]} state failure`, `investigate ${posts[2]} state -`].sort());
});

test('an unknown template field fails with invalid_watcher', () => {
  const b = newRook();
  config(b, [herdrWatcher({}, { text: 'see {{message.text}}' })]);
  const r = rk(b, ['watch', '--once', '--json']);
  assert.equal(r.code, 1);
  assert.equal(r.errJson().reason, 'invalid_watcher');
  assert.match(r.errJson().message, /message\.text/);
});

test('every other config refusal fails with its code', () => {
  const many = Array.from({ length: 33 }, (_, i) => herdrWatcher({ id: `w${i}` }));
  const rows = [
    ['a group-writable file', () => [[herdrWatcher()], 0o620], 'insecure_config'],
    ['an other-writable file', () => [[herdrWatcher()], 0o602], 'insecure_config'],
    ['an unknown action type', () => [[herdrWatcher({}, { type: 'shell' })]], 'invalid_watcher'],
    ['33 watchers', () => [many], 'invalid_watcher'],
    ['a bad watcher id', () => [[herdrWatcher({ id: 'Bad Id' })]], 'invalid_watcher'],
    ['a pane with a leading dash', () => [[herdrWatcher({}, { pane: '-x' })]], 'invalid_watcher'],
    ['a pane with a space', () => [[herdrWatcher({}, { pane: 'w1 p2' })]], 'invalid_watcher'],
    ['a template inside exec argv', () => [[{ id: 'x', tail: 'ci/', action: { type: 'exec', argv: ['echo', '{{message.id}}'] } }]], 'invalid_watcher'],
  ];
  for (const [name, build, code] of rows) {
    const b = newRook();
    const [watchers, mode] = build();
    config(b, watchers, mode);
    const r = rk(b, ['watch', '--once', '--json']);
    assert.equal(r.code, 1, name);
    assert.equal(r.errJson().reason, code, name);
  }
});

test('the herdr action counts each nudge failure shape as a failure and retries three times', () => {
  const rows = [
    ['a spawn error', { PATH: barePath() }, 0],
    ['a non-zero exit', { HERDR_STUB_MODE: 'prompt-fail' }, 4],
    ['exit 0 with agent_blocked', { HERDR_STUB_MODE: 'prompt-blocked' }, 4],
    ['a JSON error body on stdout', { HERDR_STUB_MODE: 'prompt-error' }, 4],
    ['a JSON error body on stderr', { HERDR_STUB_MODE: 'prompt-stderr-error' }, 4],
    ['the live agent_blocked shape', { HERDR_STUB_MODE: 'prompt-live-blocked' }, 4],
  ];
  for (const [name, extra, attempts] of rows) {
    const b = newRook();
    config(b, [herdrWatcher()]);
    rk(b, ['post', 'ci/x', 'event']);
    assert.equal(watchOnce(b, extra).code, 0, name);
    assert.ok(types(b).includes('watcher.failed'), name);
    assert.equal(prompts(b).length, attempts, name);
  }
  const ok = newRook();
  config(ok, [herdrWatcher()]);
  rk(ok, ['post', 'ci/x', 'event']);
  watchOnce(ok);
  assert.deepEqual([types(ok).includes('watcher.failed'), prompts(ok).length], [false, 1]);
});

test('a failing action retries, then fails once into one open card, and a spawn error does not stop the watcher', async () => {
  const b = newRook();
  config(b, [
    { id: 'broken', tail: 'ci/', action: { type: 'exec', argv: ['/nonexistent/program'] } },
    herdrWatcher({ id: 'later' }),
  ]);
  rk(b, ['post', 'ci/x', 'first event']);
  const run1 = watchOnce(b, { HERDR_STUB_MODE: 'prompt-fail' });
  assert.equal(run1.code, 0, run1.err);
  assert.equal(prompts(b).length, 4, 'the second watcher kept going after the first one failed');
  const failures = rk(b, ['events', '--type', 'watcher.failed', '--json']).json().events;
  assert.deepEqual(failures.map((e) => e.payload.watcher).sort(), ['broken', 'later']);
  const cards = rk(b, ['read', 'rookery/watchers', '--json']).json().threads;
  assert.equal(cards.length, 2, 'one open card for each watcher');
  assert.ok(cards.every((t) => t.message.labels['rookery.inbox'] === 'open' && t.message.by.startsWith('watcher:')));
  assert.equal(rk(b, ['inbox', '--json']).json().items.filter((i) => i.type === 'watcher').length, 2);

  rk(b, ['post', 'ci/x', 'second event']);
  watchOnce(b, { HERDR_STUB_MODE: 'prompt-fail' });
  const after = rk(b, ['read', 'rookery/watchers', '--json']).json().threads;
  assert.equal(after.length, 2, 'a second failure adds no card');
  assert.deepEqual(after.map((t) => t.replyCount), [1, 1], 'it replies to the open card');
  const cursor = rk(b, ['events', '--type', 'message.posted', '--channel', 'ci/', '--json']).json().events.at(-1).cursor;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
  assert.ok(db.prepare("SELECT cursor FROM watchers WHERE id = 'later'").get().cursor >= cursor, 'the cursor moved past the failed event');
  db.close();
});

test('a watcher ignores its own events, and exec gets the event and an allowlisted environment', () => {
  const b = newRook();
  const dump = join(b.root, 'exec-dump');
  const script = join(b.root, 'exec.js');
  mkdirSync(dump);
  writeFileSync(script, `const fs = require('node:fs'); const stdin = fs.readFileSync(0, 'utf8'); fs.writeFileSync(${JSON.stringify(dump)} + '/' + process.env.ROOKERY_EVENT_CURSOR, JSON.stringify({ stdin, env: process.env }));`);
  config(b, [{ id: 'ci-exec', tail: 'ci/', action: { type: 'exec', argv: [NODE, script] } }]);
  const mine = rk(b, ['post', 'ci/x', 'written by the watcher itself'], { ROOKERY_PROFILE: 'watcher:ci-exec' }).out.trim();
  const theirs = rk(b, ['post', 'ci/x', 'written by someone else', '--json']).json();
  const sentinel = join(b.root, 'sentinel-run');
  mkdirSync(sentinel);
  writeFileSync(join(sentinel, 'run.json'), JSON.stringify({ state: 'running' }));
  const r = watchOnce(b, { SECRET_MARKER: 'leak', ANTHROPIC_API_KEY: 'sk-secret', BORK_RUN_DIR: sentinel, BORK_RUN_ID: 'sentinel-run', GIT_DIR: '/bad' });
  assert.equal(r.code, 0, r.err);
  const files = readdirSync(dump);
  assert.deepEqual(files, [String(theirs.cursor)], `only the other actor's event ran exec, not ${mine}`);
  const got = JSON.parse(readFileSync(join(dump, files[0]), 'utf8'));
  assert.equal(JSON.parse(got.stdin).message.id, theirs.message.id);
  const keys = Object.keys(got.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort();
  assert.deepEqual(keys, ['AGENT_HANDOFFS_DIR', 'HOME', 'PATH', 'ROOKERY_EVENT_CURSOR', 'ROOKERY_EVENT_TYPE', 'ROOKERY_HOME', 'ROOKERY_MESSAGE_ID', 'ROOKERY_PROFILE']);
  assert.deepEqual([got.env.ROOKERY_EVENT_TYPE, got.env.ROOKERY_MESSAGE_ID, got.env.ROOKERY_PROFILE, got.env.ROOKERY_EVENT_CURSOR], ['message.posted', theirs.message.id, 'watcher:ci-exec', String(theirs.cursor)]);
});

test('watch --check writes nothing, exits non-zero and prints one line for each problem', async () => {
  const b = newRook();
  rk(b, ['post', 'ci/x', 'seed']);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
  const snapshot = () => ({ version: db.prepare('PRAGMA data_version').get().data_version, db: readFileSync(join(b.rk, 'general.db')).toString('hex'), events: db.prepare('SELECT COUNT(*) AS n FROM events').get().n });
  const before = snapshot();
  config(b, [herdrWatcher({ id: 'Bad Id' }), herdrWatcher({ id: 'two' }, { pane: '-x' }), herdrWatcher({ id: 'three' }, { text: '{{message.text}}' })]);
  const bad = rk(b, ['watch', '--check']);
  assert.equal(bad.code, 1);
  assert.equal(bad.out.trim().split('\n').length, 3, bad.out);
  config(b, [herdrWatcher()]);
  const missing = rk(b, ['watch', '--check']);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /w1:p2 failed/);
  const present = rk(b, ['watch', '--check'], { HERDR_STUB_AGENTS: 'w1:p2' });
  assert.deepEqual([present.code, present.out.trim()], [0, 'ok: 1 watcher']);
  assert.deepEqual(snapshot(), before);
  db.close();
});

test('a second watch on the same board fails with watcher_running until the 60 s lease lapses', async () => {
  const b = newRook();
  config(b, [herdrWatcher()]);
  const first = rkAsync(b, ['watch'], {}, { onStart: (p) => { b.watcher = p; } });
  const { DatabaseSync } = await import('node:sqlite');
  let held = null;
  for (let i = 0; i < 100 && !held; i++) {
    await sleep(50);
    try { const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true }); held = db.prepare("SELECT until FROM runner WHERE name = 'watch'").get(); db.close(); } catch { /* not created yet */ }
  }
  assert.ok(held, 'the first watch holds the lease');
  const second = rk(b, ['watch', '--once', '--json']);
  assert.equal(second.errJson().reason, 'watcher_running');
  assert.match(second.errJson().hint, /wait 60 s after it was killed/);
  b.watcher.kill('SIGKILL');
  await first;
  assert.equal(rk(b, ['watch', '--once', '--json']).errJson().reason, 'watcher_running', 'a killed watch leaves its lease until it lapses');
  const later = new Date(held.until + 5000).toISOString();
  assert.equal(rk(b, ['watch', '--once'], { ROOKERY_NOW: later }).code, 0, 'a new watch takes over the expired lease');
});

test('a slow action holds up only its own watcher, and the runner lease keeps renewing while it runs (N6)', async () => {
  const b = newRook();
  const gate = join(b.root, 'gate');
  const started = join(b.root, 'slow-started');
  const slow = join(b.root, 'slow.js');
  const fast = join(b.root, 'fast.js');
  // The slow action stays alive until the fast watcher's action has run (or 8 s), then for 2.5 s more.
  writeFileSync(slow, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, '1'); const t = Date.now(); const wait = () => (fs.existsSync(${JSON.stringify(gate)}) || Date.now() - t > 8000) ? setTimeout(() => process.exit(fs.existsSync(${JSON.stringify(gate)}) ? 0 : 1), 2500) : setTimeout(wait, 20); wait();`);
  writeFileSync(fast, `require('node:fs').writeFileSync(${JSON.stringify(gate)}, '1');`);
  config(b, [
    { id: 'slow', tail: 'ci/', action: { type: 'exec', argv: [NODE, slow] } },
    { id: 'fast', tail: 'ci/', action: { type: 'exec', argv: [NODE, fast] } },
  ]);
  rk(b, ['post', 'ci/x', 'one event for both']);
  const lease = { ROOKERY_WATCH_LEASE_MS: '900' };
  const first = rkAsync(b, ['watch', '--once', '--from-start', '--json'], { ...BACKOFF, ...lease });
  for (let i = 0; i < 100 && !existsSync(started); i++) await sleep(50);
  assert.ok(existsSync(started), 'the slow action started');
  await sleep(1500); // longer than the whole lease, so only renewals keep it alive
  const second = rk(b, ['watch', '--once', '--json'], lease);
  assert.equal(second.errJson().reason, 'watcher_running', 'the lease was renewed while the action ran');
  assert.match(second.errJson().hint, /wait 0\.9 s after it was killed/, 'the hint names the lease in force');
  const done = await first;
  assert.equal(done.code, 0, done.err);
  assert.ok(existsSync(gate), 'the fast watcher ran while the slow action was still running');
  assert.ok(!types(b).includes('watcher.failed'), 'the slow action exited 0 only because the fast one ran concurrently');
});

// A running watch with one exec watcher that leaves a file named for each message it delivers. It has delivered `first`.
async function deliveringWatch(b, extra) {
  const dump = join(b.root, 'delivered');
  const script = join(b.root, 'deliver.js');
  mkdirSync(dump);
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(dump)} + '/' + process.env.ROOKERY_MESSAGE_ID, '1');`);
  config(b, [{ id: 'deliver', tail: 'ci/', action: { type: 'exec', argv: [NODE, script] } }]);
  const w = { delivered: (id) => existsSync(join(dump, id)), post: (text) => rk(b, ['post', 'ci/x', text, '--json']).json().message.id };
  const first = w.post('first');
  w.pending = rkAsync(b, ['watch', '--from-start', '--json'], { ...BACKOFF, ...extra }, { onStart: (p) => { w.proc = p; } });
  for (let i = 0; i < 100 && !w.delivered(first); i++) await sleep(50);
  assert.ok(w.delivered(first), 'the watch delivered an event while it held the lease');
  // The watch's result if it exits within ms; otherwise it is killed by its PID and the test fails.
  w.exitWithin = async (ms, why) => {
    const res = await Promise.race([w.pending, sleep(ms).then(() => null)]);
    if (!res) { w.proc.kill('SIGKILL'); await w.pending; assert.fail(why); }
    return res;
  };
  return w;
}
const lostLease = (res) => {
  assert.equal(res.code, 1, res.err);
  assert.equal(res.err.trim().split('\n').length, 1, res.err);
  assert.equal(res.errJson().reason, 'watcher_running');
  assert.equal(res.out, '', 'a stopped watch prints no {"exit":0} result');
};
async function takeOver(b) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'));
  db.exec('PRAGMA busy_timeout=5000');
  db.prepare("UPDATE runner SET holder = 'intruder', until = ? WHERE name = 'watch'").run(Date.now() + 60_000);
  db.close();
}

test('a watch that loses its runner lease stops delivering and exits with watcher_running', async () => {
  const b = newRook();
  const w = await deliveringWatch(b, { ROOKERY_WATCH_LEASE_MS: '300' });
  await takeOver(b);
  await sleep(250); // more than one renewal (a third of the 300 ms lease)
  const after = w.post('after the takeover');
  lostLease(await w.exitWithin(2000, 'the watch kept running after another watch took its lease'));
  await sleep(300);
  assert.ok(!w.delivered(after), 'no event posted after the takeover was delivered');
});

test('a renewal that finds another holder stops an idle watch within a third of the lease', async () => {
  const b = newRook();
  const w = await deliveringWatch(b, { ROOKERY_WATCH_LEASE_MS: '3000' }); // renewed every 1000 ms
  await takeOver(b);
  lostLease(await w.exitWithin(1500, 'the idle watch ran on after a renewal found another holder'));
});

test('a takeover during a failing first attempt stops the retries and writes no failure card', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  for (const backoff of ['0,0,0', '200,200,200']) {
    const b = newRook();
    const count = join(b.root, 'count');
    const script = join(b.root, 'fail.js');
    // The first attempt hands the lease to another holder, then fails.
    writeFileSync(script, `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(count)}, 'x');
if (fs.readFileSync(${JSON.stringify(count)}, 'utf8').length === 1) {
  const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(${JSON.stringify(join(b.rk, 'general.db'))}); d.exec('PRAGMA busy_timeout=5000');
  d.prepare("UPDATE runner SET holder = 'intruder', until = ? WHERE name = 'watch'").run(Date.now() + 60000); d.close();
}
process.exit(1);`);
    config(b, [{ id: 'flaky', tail: 'ci/', action: { type: 'exec', argv: [NODE, script] } }]);
    const posted = rk(b, ['post', 'ci/x', 'event', '--json']).json().cursor;
    const r = rk(b, ['watch', '--once', '--from-start', '--json'], { ROOKERY_WATCH_BACKOFF_MS: backoff });
    assert.equal(readFileSync(count, 'utf8').length, 1, `backoff ${backoff}: no retry after the takeover`);
    lostLease(r);
    assert.ok(!types(b).includes('watcher.failed'), `backoff ${backoff}: no failure card`);
    const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
    assert.ok(db.prepare("SELECT cursor FROM watchers WHERE id = 'flaky'").get().cursor < posted, `backoff ${backoff}: the cursor stayed before the event`);
    db.close();
  }
});

test('a lease lost while an action runs stops the action and prints no result', async () => {
  const b = newRook();
  const pidFile = join(b.root, 'action.pid');
  const script = join(b.root, 'long.js');
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  config(b, [{ id: 'long', tail: 'ci/', action: { type: 'exec', argv: [NODE, script] } }]);
  rk(b, ['post', 'ci/x', 'one event']);
  let proc;
  const pending = rkAsync(b, ['watch', '--from-start', '--json'], { ...BACKOFF, ROOKERY_WATCH_LEASE_MS: '300' }, { onStart: (p) => { proc = p; } });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
  assert.ok(existsSync(pidFile), 'the action started');
  const childPid = Number(readFileSync(pidFile, 'utf8'));
  await takeOver(b);
  const res = await Promise.race([pending, sleep(2000).then(() => null)]);
  if (!res) { proc.kill('SIGKILL'); process.kill(childPid, 'SIGKILL'); await pending; assert.fail('the watch kept running after another watch took its lease'); }
  lostLease(res);
  for (let i = 0; i < 40; i++) { try { process.kill(childPid, 0); await sleep(50); } catch { break; } }
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'the action child is gone');
});

test('a watch checks its lease before each delivery, so a takeover between renewals delivers nothing', async () => {
  const b = newRook();
  const w = await deliveringWatch(b, {}); // the 60 s lease: the next renewal is 20 s away
  await takeOver(b);
  const after = w.post('right after the takeover');
  lostLease(await w.exitWithin(2000, 'the watch delivered after a takeover because no renewal had run yet'));
  assert.ok(!w.delivered(after), 'the event posted after the takeover was not delivered');
});

test('a renewal skipped on a busy store is not a loss while the lease lasts, but a lapse is', async () => {
  const b = newRook();
  const w = await deliveringWatch(b, { ROOKERY_WATCH_LEASE_MS: '600' }); // renewed every 200 ms
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'));
  db.exec('PRAGMA busy_timeout=5000');
  // The outside lock must never stall the watch's own cursor write, only its renewals: wait until it has caught up.
  const caughtUp = async () => {
    const at = () => db.prepare("SELECT (SELECT cursor FROM watchers WHERE id = 'deliver') AS c, (SELECT MAX(cursor) FROM events) AS m").get();
    for (let i = 0; i < 100 && at().c < at().m; i++) await sleep(20);
    assert.equal(at().c, at().m, 'the watch caught up with every event');
  };
  await caughtUp();
  db.exec('BEGIN IMMEDIATE');
  await sleep(250); // at least one renewal finds the lock held; the lease still has 150 ms or more
  db.exec('ROLLBACK');
  const kept = w.post('after a skipped renewal');
  for (let i = 0; i < 40 && !w.delivered(kept); i++) await sleep(50);
  assert.ok(w.delivered(kept), 'a busy renewal with time left on the lease did not stop the watch');
  await caughtUp();
  db.exec('BEGIN IMMEDIATE');
  await sleep(1100); // past the lease's until with every renewal skipped
  db.exec('ROLLBACK'); // before waiting: the exit drops the lease with a write
  db.close();
  lostLease(await w.exitWithin(2000, 'the watch kept running after its lease lapsed without a renewal'));
});

test('SIGTERM to watch stops a running exec action instead of orphaning it (N10)', async () => {
  const b = newRook();
  const pidFile = join(b.root, 'action.pid');
  const script = join(b.root, 'long.js');
  writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  config(b, [{ id: 'long', tail: 'ci/', action: { type: 'exec', argv: [NODE, script] } }]);
  rk(b, ['post', 'ci/x', 'one event']);
  let proc;
  const pending = rkAsync(b, ['watch', '--once', '--from-start', '--json'], BACKOFF, { onStart: (p) => { proc = p; } });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
  assert.ok(existsSync(pidFile), 'the action started');
  const childPid = Number(readFileSync(pidFile, 'utf8'));
  proc.kill('SIGTERM');
  const res = await pending;
  assert.equal(res.code, 143, res.err);
  for (let i = 0; i < 40; i++) { try { process.kill(childPid, 0); await sleep(50); } catch { break; } }
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'the action child is gone');
  assert.ok(!types(b).includes('watcher.failed'), 'a signal is not an action failure');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
  const cursor = db.prepare("SELECT cursor FROM watchers WHERE id = 'long'").get().cursor;
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE cursor > ? AND type = 'message.posted'").get(cursor).n, 1, 'the cursor stayed before the event, so the next watch delivers it again');
  db.close();
});

test('the herdr action and desk-start give their child only named herdr variables, never a HERDR_ prefix match (N12)', () => {
  const b = newRook();
  const repo = mkRepo(b);
  const spyLog = join(b.root, 'herdr-spy.jsonl');
  const bin = join(b.root, 'herdr-spy');
  mkdirSync(bin);
  // A herdr that records each call's argv and environment. desk-start needs a pane from tab create; '{}' answers the rest.
  const created = '{"result":{"root_pane":{"pane_id":"w9:p7","tab_id":"w9:t7","workspace_id":"w9"},"tab":{"tab_id":"w9:t7"},"type":"tab_created"}}';
  const stub = join(bin, 'herdr');
  writeFileSync(stub, `#!/usr/bin/env node\nconst fs = require('node:fs'); const argv = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(spyLog)}, JSON.stringify({ argv, env: process.env }) + '\\n'); process.stdout.write(argv[0] === 'tab' && argv[1] === 'create' && !argv.includes('--help') ? ${JSON.stringify(created)} : '{}');\n`);
  chmodSync(stub, 0o755);
  const spied = () => readFileSync(spyLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const hostile = { HERDR_EXTRA: 'leak', HERDR_PLUGIN_CONTEXT_JSON: 'leak', SECRET_MARKER: 'leak', ANTHROPIC_API_KEY: 'sk-secret', HERDR_ENV: '1', HERDR_PANE_ID: 'tw:p1', HERDR_WORKSPACE_ID: 'tw' };
  config(b, [
    herdrWatcher({}, { text: 'rookery {{message.id}}' }),
    { id: 'desk', tail: 'ci/', action: { type: 'desk-start', repo, goal: 'investigate {{message.id}}' } },
  ]);
  rk(b, ['post', 'ci/x', 'event']);
  const r = watchOnce(b, { ...hostile, PATH: `${bin}:${barePath()}` });
  assert.equal(r.code, 0, r.err);
  assert.ok(!types(b).includes('watcher.failed'), 'both actions succeeded');
  const all = spied();
  const prompt = all.filter((c) => c.argv[0] === 'agent' && c.argv[1] === 'prompt');
  const desk = all.filter((c) => c.argv[0] !== 'agent');
  assert.equal(prompt.length, 1, 'the herdr action reached the spy');
  assert.ok(desk.some((c) => c.argv[0] === 'tab' && c.argv[1] === 'create'), 'desk-start reached the spy');
  for (const c of all) {
    const herdrKeys = Object.keys(c.env).filter((k) => k.startsWith('HERDR_')).sort();
    assert.deepEqual(herdrKeys, ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID'], `herdr ${c.argv.slice(0, 2).join(' ')}: the named herdr variables arrive, HERDR_EXTRA and HERDR_PLUGIN_CONTEXT_JSON do not`);
    assert.ok(!('SECRET_MARKER' in c.env) && !('ANTHROPIC_API_KEY' in c.env), `herdr ${c.argv.slice(0, 2).join(' ')}`);
  }
  // The herdr action's child gets nothing but the base and herdr variables; desk-start's carries rookery's and desk's too.
  const seen = prompt[0].env;
  assert.ok(Object.keys(seen).every((k) => k.startsWith('HERDR_') || ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', '__CF_USER_TEXT_ENCODING'].includes(k)), `unexpected variables: ${Object.keys(seen)}`);
  // watch --check asks herdr about the pane with the same environment.
  rmSync(spyLog);
  const chk = rk(b, ['watch', '--check'], { ...hostile, PATH: `${bin}:${barePath()}` });
  assert.ok(chk.code !== undefined);
  const got = spied().filter((c) => c.argv[0] === 'agent' && c.argv[1] === 'get');
  assert.equal(got.length, 1, 'the --check herdr call reached the spy');
  assert.ok(!('HERDR_EXTRA' in got[0].env) && !('HERDR_PLUGIN_CONTEXT_JSON' in got[0].env), 'the --check herdr call');
});
