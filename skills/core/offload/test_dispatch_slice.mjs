// test_dispatch_slice.mjs — one call from "block written" to "builder running".
//
// Dispatching a slice used to be eight to eleven separate architect turns:
// resolve the key, init the handoff, create the worktree, set Next slice, add
// the ledger row, run dispatch.sh, flip status, record the pane, arm the bridge.
// Each one was a full model round trip, and any of them could be skipped.
// dispatch-slice.sh does all of it deterministically and prints the one bridge
// command that still has to run in the architect's background. Correctives
// reuse the warm builder when it is still at its prompt instead of booting a
// fresh one.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';
import test, { after } from 'node:test';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLICE = join(HERE, 'dispatch-slice.sh');
const HANDOFF = join(HERE, 'handoff.mjs');
const NODE = process.execPath;
const BOX = mkdtempSync(join(tmpdir(), 'ofl-ds-'));

// A live builder stands in as a throwaway `sleep`, never the test runner's own pid: when a warm send
// fails, dispatch-slice.sh force-replaces the builder and dispatch.sh sends it SIGTERM and SIGKILL.
const builders = [];
const liveBuilder = () => {
  const child = spawn('sleep', ['600'], { stdio: 'ignore' });
  child.unref();
  builders.push(child);
  return child.pid;
};
after(() => { for (const b of builders) { try { b.kill('SIGKILL'); } catch {} } });
process.on('exit', () => rmSync(BOX, { recursive: true, force: true }));

const BIN = join(BOX, 'bin');
const LOG = join(BOX, 'calls.log');
mkdirSync(BIN, { recursive: true });
const stub = (name) => {
  const p = join(BIN, name);
  writeFileSync(p, `#!/usr/bin/env bash\necho "${name} $*" >> "${LOG}"\n`);
  chmodSync(p, 0o755);
};
['tmux', 'claude', 'codex', 'osascript'].forEach(stub);
writeFileSync(join(BIN, 'quota-axi'), '#!/usr/bin/env bash\nexit 1\n');
chmodSync(join(BIN, 'quota-axi'), 0o755);
// herdr: tab creation for dispatch.sh, pane/tab lookups for the ledger's pane
// check, and `pane run` for both the launch and the corrective send.
writeFileSync(join(BIN, 'herdr'), `#!/usr/bin/env bash
echo "herdr $*" >> "${LOG}"
case "$1 $2" in
  "tab create")
    if [ "\${HERDR_STUB_MODE:-ok}" = "fail-create" ]; then echo 'herdr: workspace wZ not found' >&2; exit 1; fi
    echo '{"result":{"root_pane":{"pane_id":"w9:p7","tab_id":"w9:t7","workspace_id":"w9"},"tab":{"tab_id":"w9:t7"},"type":"tab_created"}}' ;;
  "pane run") exit 0 ;;
  "pane get") printf '{"result":{"pane":{"pane_id":"%s","tab_id":"w9:t7"}},"type":"pane_info"}\\n' "$3" ;;
  "tab get") printf '{"result":{"tab":{"tab_id":"%s","label":"builder","pane_count":1}},"type":"tab_info"}\\n' "$3" ;;
  "pane current") echo '{"result":{"pane":{"pane_id":"w5:p1","tab_id":"w5:t1","workspace_id":"w5"},"type":"pane_current"}}' ;;
esac
`);
chmodSync(join(BIN, 'herdr'), 0o755);

const TEST_PATH = `${BIN}:${dirname(process.execPath)}:/usr/bin:/bin`;
const CONFIG = join(BOX, 'config.json');
writeFileSync(CONFIG, JSON.stringify({ dispatch: { rules: [{ when: 'test', use: [{ harness: 'claude' }], why: 'test' }] } }));

const BLOCK = join(BOX, 'block.md');
writeFileSync(BLOCK, 'Execute the nav slice in the worktree.\nAcceptance: 3 criteria.\n');
const FIX = join(BOX, 'fix.md');
writeFileSync(FIX, 'Corrective: blocker B1 token leak; blocker B2 missing test.\n');

// Hermetic: the child env is an allowlist (PATH, HOME, TMPDIR and this test's own
// variables), never the ambient one, so the architect's BORK_RUN_DIR, run
// registry, round cap or session ids cannot reach a dispatch.
const env = (extra = {}) => ({
  PATH: TEST_PATH, HOME: BOX, TMPDIR: tmpdir(),
  AGENT_HANDOFFS_DIR: BOX, CLAUDE_CODE_SESSION_ID: 'arch', BORKWEB_SKILLS_CONFIG: CONFIG,
  HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w3', TMUX: '', ...extra,
});
const hoff = (args) => execFileSync(NODE, [HANDOFF, ...args], { encoding: 'utf8', env: env() }).trim();
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...env(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

// A builder's finish. `ready` refuses Gate results with no `Head:` line naming the
// worktree's HEAD, so write that line, then flip the doc to results-ready.
const headLine = (doc) => {
  const cwd = /^cwd: (.*)$/m.exec(readFileSync(doc, 'utf8'))[1].trim();
  hoff(['section', 'append', doc, 'Gate results', '--text', `Head: ${git(cwd, ['rev-parse', 'HEAD'])}`]);
};
const finish = (doc) => {
  headLine(doc);
  hoff(['status', doc, 'results-ready']);
};

// A fresh repo per test so worktrees and ledgers never collide.
let n = 0;
function repo() {
  const r = join(BOX, `repo-${++n}`);
  mkdirSync(r, { recursive: true });
  git(r, ['init', '-q', '-b', 'main']);
  writeFileSync(join(r, 'README.md'), 'hi\n');
  git(r, ['add', '.']);
  git(r, ['commit', '-q', '-m', 'init']);
  return r;
}

const run = (args, extra = {}) => {
  rmSync(LOG, { force: true });
  const stdout = execFileSync('bash', [SLICE, ...args], { encoding: 'utf8', env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  try { log = readFileSync(LOG, 'utf8'); } catch {}
  return { stdout, log };
};
const runFail = (args, extra = {}) => {
  rmSync(LOG, { force: true });
  try {
    execFileSync('bash', [SLICE, ...args], { encoding: 'utf8', env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    throw new Error('expected dispatch-slice to fail but it exited 0');
  } catch (e) {
    if (!('status' in e) || e.status === 0) throw e;
    let log = '';
    try { log = readFileSync(LOG, 'utf8'); } catch {}
    return { status: e.status, stderr: String(e.stderr || ''), stdout: String(e.stdout || ''), log };
  }
};
const status = (doc) => readFileSync(doc, 'utf8').match(/^status:\s*(.*)$/m)[1].trim();

test('usage: missing arguments exit 2 with a usage line', () => {
  const r = runFail([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage: dispatch-slice\.sh/);
});

test('fresh slice: worktree, handoff, Next slice, dispatch, status, pane sidecar and the bridge line, in one call', () => {
  const R = repo();
  const WT = join(BOX, 'wt-fresh');
  const { stdout, log } = run([R, WT, 'feat/nav', BLOCK, '--title', 'nav links']);

  assert.ok(existsSync(join(WT, 'README.md')), 'worktree was created');
  assert.equal(git(WT, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/nav');

  const doc = hoff(['path', WT, 'arch']);
  assert.ok(existsSync(doc), 'handoff doc exists at the canonical path');
  assert.match(readFileSync(doc, 'utf8'), /## Next slice\n[\s\S]*Execute the nav slice/);
  assert.match(readFileSync(doc, 'utf8'), /^title: nav links$/m);
  assert.equal(status(doc), 'dispatched');

  assert.match(log, /^herdr tab create --workspace w3 .*--label builder/m);
  assert.match(log, /^herdr pane run w9:p7 bash \S+\.sh/m);
  const pane = readFileSync(`${doc}.pane`, 'utf8');
  assert.match(pane, /^frontend=herdr$/m);
  assert.match(pane, /^pane=w9:p7$/m);
  assert.match(pane, /^tab=w9:t7$/m);
  assert.match(pane, /^harness=claude$/m);

  assert.match(stdout, /new herdr tab w9:t7/);
  assert.match(stdout, /dispatch-slice: worktree .*wt-fresh on feat\/nav \(created\)/);
  assert.match(stdout, new RegExp(`^NEXT \\(background\\): WFR_BOARD_CWD="${R.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" bash "\\S+/complete/wait-for-ready\\.sh" "${doc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" builder$`, 'm'));
});

test('with a ledger and --id, the row is added and marked dispatched with the verified pane', () => {
  const R = repo();
  const WT = join(BOX, 'wt-ledger');
  hoff(['ledger', 'init', R, 'ship nav']);
  run([R, WT, 'feat/nav', BLOCK, '--id', '3', '--title', 'nav links']);
  const l = JSON.parse(hoff(['ledger', 'show', R]));
  const s = l.slices.find((x) => x.id === '3');
  assert.ok(s, 'row 3 exists');
  assert.equal(s.state, 'dispatched');
  assert.equal(s.pane, 'w9:p7');
  assert.equal(s.branch, 'feat/nav');
  assert.equal(s.cwd, WT);
  assert.equal(s.handoff, hoff(['path', WT, 'arch']));
  assert.deepEqual(s.history.map((h) => h.state), ['specced', 'dispatched']);
});

test('a row specced earlier is updated, not duplicated', () => {
  const R = repo();
  const WT = join(BOX, 'wt-prespecced');
  hoff(['ledger', 'init', R, 'g']);
  hoff(['ledger', 'add', R, '--id', '1', '--title', 'pre', '--state', 'specced']);
  run([R, WT, 'feat/pre', BLOCK, '--id', '1']);
  const l = JSON.parse(hoff(['ledger', 'show', R]));
  assert.equal(l.slices.length, 1);
  assert.equal(l.slices[0].state, 'dispatched');
  assert.equal(l.slices[0].title, 'pre', 'title survives when --title is not given');
});

test('an existing worktree is reused (pre-warmed by the architect), not recreated', () => {
  const R = repo();
  const WT = join(BOX, 'wt-reuse');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/warm', WT]);
  writeFileSync(join(WT, 'warm.marker'), 'installed\n');
  const { stdout } = run([R, WT, 'feat/warm', BLOCK]);
  assert.ok(existsSync(join(WT, 'warm.marker')), 'worktree contents untouched');
  assert.match(stdout, /\(reused\)/);
});

test('a failed launch leaves status specced, the ledger row specced, and prints no bridge line', () => {
  const R = repo();
  const WT = join(BOX, 'wt-fail');
  hoff(['ledger', 'init', R, 'g']);
  const r = runFail([R, WT, 'feat/fail', BLOCK, '--id', '7'], { HERDR_STUB_MODE: 'fail-create' });
  assert.notEqual(r.status, 0);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(status(doc), 'specced');
  assert.equal(JSON.parse(hoff(['ledger', 'show', R])).slices[0].state, 'specced');
  assert.doesNotMatch(r.stdout, /^NEXT/m);
  assert.match(r.stderr, /FAILED to open a herdr tab/);
});

test('corrective into a warm builder: no new tab, the brief goes into the pane, status flips back to dispatched', () => {
  const R = repo();
  const WT = join(BOX, 'wt-warm');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/warm2', BLOCK, '--id', '2', '--title', 'auth']);
  const doc = hoff(['path', WT, 'arch']);
  // The builder finished and reported; its process is still at the prompt.
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  hoff(['ledger', 'set', R, '2', '--state', 'rejected', '--verdict', 'review = do not land: token leak (unnamed) checkable: no']);

  const { stdout, log } = run([R, WT, 'feat/warm2', FIX, '--id', '2', '--corrective']);
  assert.doesNotMatch(log, /tab create/, 'no second builder was launched');
  assert.match(log, /^herdr pane run w9:p7 .*Next slice/m, 'the corrective was typed into the warm pane');
  assert.match(readFileSync(doc, 'utf8'), /## Next slice\n[\s\S]*blocker B1 token leak/);
  assert.match(hoff(['section', 'get', doc, 'Next slice']), /blocker B1 token leak[\s\S]*\nON A CORRECTIVE[\s\S]*`Carried:[\s\S]*blocker: before the fix/, 'the dispatcher appended the corrective rules');
  assert.equal(status(doc), 'dispatched');
  assert.match(stdout, /dispatch-slice: corrective sent into herdr pane w9:p7 \(warm builder pid \d+\)/);
  assert.match(stdout, /^NEXT \(background\)/m, 'the bridge still has to be re-armed');
  const s = JSON.parse(hoff(['ledger', 'show', R])).slices[0];
  assert.equal(s.state, 'dispatched');
  assert.equal(s.pane, 'w9:p7');
});

test('corrective after results records the rejection with its verdict; a follow-up after acceptance does not', () => {
  // Architects sent most correctives straight from results-ready, so the
  // ledger never held a rejection: a DO NOT LAND with two criticals read as
  // zero rejections in the run report.
  const R = repo();
  const WT = join(BOX, 'wt-verdict');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/verdict', BLOCK, '--id', '4', '--title', 'sort']);
  const doc = hoff(['path', WT, 'arch']);
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  hoff(['ledger', 'set', R, '4', '--state', 'results-ready']);
  run([R, WT, 'feat/verdict', FIX, '--id', '4', '--corrective', '--verdict', 'gates green; review = DO NOT LAND: drag bug (named C3) checkable: lint']);
  let s = JSON.parse(hoff(['ledger', 'show', R])).slices[0];
  assert.deepEqual(s.history.map((h) => h.state), ['specced', 'dispatched', 'results-ready', 'rejected', 'dispatched']);
  assert.equal(s.history[3].verdict, 'gates green; review = DO NOT LAND: drag bug (named C3) checkable: lint');

  hoff(['ledger', 'set', R, '4', '--state', 'accepted', '--verdict', 'SAFE TO LAND']);
  run([R, WT, 'feat/verdict', FIX, '--id', '4', '--corrective']);
  s = JSON.parse(hoff(['ledger', 'show', R])).slices[0];
  assert.deepEqual(s.history.slice(-2).map((h) => h.state), ['accepted', 'dispatched'], 'a follow-up is not a rejection');

  // A later review that sends accepted work back is a rejection, so the run
  // report counts it (one run sent accepted work back three times and the
  // ledger recorded none of them).
  finish(doc);
  hoff(['ledger', 'set', R, '4', '--state', 'accepted', '--verdict', 'SAFE TO LAND']);
  run([R, WT, 'feat/verdict', FIX, '--id', '4', '--corrective', '--verdict', 'security review = DO NOT LAND: lockout guard fails open (unnamed) checkable: test']);
  s = JSON.parse(hoff(['ledger', 'show', R])).slices[0];
  assert.deepEqual(s.history.slice(-3).map((h) => h.state), ['accepted', 'rejected', 'dispatched']);
  assert.equal(s.history.at(-2).verdict, 'security review = DO NOT LAND: lockout guard fails open (unnamed) checkable: test');
});

test('corrective from unjudged results without a verdict is refused and leaves the brief alone', () => {
  // A rejection with no verdict cannot be classified by the dreaming pass over
  // review-criteria.md; refuse it before the builder's brief changes.
  const R = repo();
  const WT = join(BOX, 'wt-noverdict');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/noverdict', BLOCK, '--id', '5', '--title', 'nv']);
  const doc = hoff(['path', WT, 'arch']);
  finish(doc);
  hoff(['ledger', 'set', R, '5', '--state', 'results-ready']);
  const before = hoff(['section', 'get', doc, 'Next slice']);
  let r = runFail([R, WT, 'feat/noverdict', FIX, '--id', '5', '--corrective']);
  assert.match(r.stderr, /without --verdict/);
  r = runFail([R, WT, 'feat/noverdict', FIX, '--id', '5', '--corrective', '--verdict', 'review = DO NOT LAND: race']);
  assert.match(r.stderr, /provenance tag/);
  assert.equal(hoff(['section', 'get', doc, 'Next slice']), before, 'a refused corrective leaves Next slice as it was');
  assert.equal(JSON.parse(hoff(['ledger', 'show', R])).slices[0].state, 'results-ready');
});

test('round cap: a 4th rejected round needs the user\'s --past-cap ruling, which the ledger keeps', () => {
  const R = repo();
  const WT = join(BOX, 'wt-cap');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/cap', BLOCK, '--id', '6', '--title', 'cap']);
  const doc = hoff(['path', WT, 'arch']);
  for (let i = 1; i <= 3; i++) {
    hoff(['ledger', 'set', R, '6', '--state', 'results-ready']);
    run([R, WT, 'feat/cap', FIX, '--id', '6', '--corrective', '--verdict', `g${i} failed`]);
  }
  hoff(['ledger', 'set', R, '6', '--state', 'results-ready']);
  const before = hoff(['section', 'get', doc, 'Next slice']);
  const r = runFail([R, WT, 'feat/cap', FIX, '--id', '6', '--corrective', '--verdict', 'g4 failed']);
  assert.match(r.stderr, /rejected 4 times \(cap 3\)/);
  assert.match(r.stderr, /--past-cap/);
  assert.equal(hoff(['section', 'get', doc, 'Next slice']), before, 'nothing was sent past the cap');
  const un = runFail([R, WT, 'feat/cap', FIX, '--id', '6', '--corrective', '--past-cap', 'self-granted'], { OFFLOAD_UNATTENDED_TURN: '1' });
  assert.match(un.stderr, /unattended wake: --past-cap needs the user's own ruling/);
  assert.equal(hoff(['section', 'get', doc, 'Next slice']), before, 'an unattended wake cannot grant itself another round');
  run([R, WT, 'feat/cap', FIX, '--id', '6', '--corrective', '--past-cap', 'user: one more round, then abandon']);
  const s = JSON.parse(hoff(['ledger', 'show', R])).slices[0];
  assert.match(s.note, /past round cap \(4 > 3\): user: one more round/);
  assert.equal(s.state, 'dispatched');
});

test('a returned send-back (missing Loosened tests line) costs no rejection and no round', () => {
  const R = repo();
  const WT = join(BOX, 'wt-returned');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/returned', BLOCK, '--id', '8', '--title', 'ret']);
  hoff(['ledger', 'set', R, '8', '--state', 'results-ready']);
  hoff(['ledger', 'set', R, '8', '--state', 'returned']);
  run([R, WT, 'feat/returned', FIX, '--id', '8', '--corrective']);
  const s = JSON.parse(hoff(['ledger', 'show', R])).slices[0];
  assert.equal(s.history.filter((h) => h.state === 'rejected').length, 0);
  assert.equal(s.state, 'dispatched');
});

test('halt refuses every dispatch until unhalt', () => {
  const R = repo();
  hoff(['halt', R, 'user said stop']);
  const r = runFail([R, join(BOX, 'wt-halted'), 'feat/halted', BLOCK, '--id', '1']);
  assert.match(r.stderr, /halted \(user said stop\); nothing was dispatched/);
  hoff(['unhalt', R]);
  run([R, join(BOX, 'wt-halted'), 'feat/halted', BLOCK, '--id', '1']);
});

test('corrective when the builder is gone: re-dispatch cold and say so', () => {
  const R = repo();
  const WT = join(BOX, 'wt-cold');
  run([R, WT, 'feat/cold', BLOCK, '--title', 'cold']);
  const doc = hoff(['path', WT, 'arch']);
  rmSync(`${doc}.builder`, { force: true }); // builder exited
  finish(doc);
  // Declared change (spec v2 section 5): a one-slice run has a ledger row now, so
  // the corrective carries --verdict and the rejection lands in the row's history.
  const { stdout, log } = run([R, WT, 'feat/cold', FIX, '--corrective', '--verdict', 'g2 failed 3/5']);
  assert.match(stdout, /dispatch-slice: builder gone .*re-dispatching cold/);
  assert.match(log, /tab create/, 'a fresh builder was launched');
  assert.equal(status(doc), 'dispatched');
  assert.match(readFileSync(doc, 'utf8'), /blocker B1 token leak/);
  // The cold builder reads the block file, not the doc: the rules must be in that file too.
  const scripts = [...log.matchAll(/bash (\S+\.sh)/g)].map((m) => m[1]);
  const blockFile = /\$\(cat (\S+?)\)/.exec(readFileSync(scripts.at(-1), 'utf8'))?.[1];
  assert.ok(blockFile, 'the launch script names a block file');
  assert.match(readFileSync(blockFile, 'utf8'), /blocker B1 token leak[\s\S]*\nON A CORRECTIVE/);
  assert.equal((readFileSync(blockFile, 'utf8').match(/^ON A CORRECTIVE/gm) || []).length, 1);
  const rejected = JSON.parse(hoff(['ledger', 'show', R])).slices[0].history.find((h) => h.state === 'rejected');
  assert.equal(rejected?.verdict, 'g2 failed 3/5');
});

// --- one-slice runs: the ledger is created and the id is picked by the script ---

const ledger = (R) => JSON.parse(hoff(['ledger', 'show', R]));
const row = (R, id) => ledger(R).slices.find((s) => s.id === id);
const ledgerExists = (R) => existsSync(hoff(['ledger', 'path', R]));

test('one-slice dispatch with no ledger creates the ledger, the row and the run-dir link', () => {
  const R = repo();
  const WT = join(BOX, 'wt-one');
  const runDir = join(BOX, 'run-one');
  mkdirSync(runDir);
  run([R, WT, 'feat/one', BLOCK, '--title', 'nav links'], { BORK_RUN_DIR: runDir });
  const l = ledger(R);
  assert.equal(l.goal, 'nav links', 'the goal is the --title');
  assert.equal(l.run_dir, runDir, 'BORK_RUN_DIR is linked when the dir exists');
  assert.equal(l.slices.length, 1);
  const s = l.slices[0];
  assert.equal(s.id, '1');
  assert.equal(s.state, 'dispatched');
  assert.equal(s.pane, 'w9:p7');
  assert.equal(s.handoff, hoff(['path', WT, 'arch']));
});

test('the ledger goal is the block heading when there is no --title', () => {
  const R = repo();
  const headed = join(BOX, 'headed.md');
  writeFileSync(headed, '\n# Builder brief, slice Z\n\nDo the thing.\n');
  run([R, join(BOX, 'wt-heading'), 'feat/heading', headed]);
  assert.equal(ledger(R).goal, 'Builder brief, slice Z');
});

test('--run-dir wins over BORK_RUN_DIR; a missing BORK_RUN_DIR is ignored', () => {
  const win = repo();
  const a = join(BOX, 'run-a'); const b = join(BOX, 'run-b');
  mkdirSync(a); mkdirSync(b);
  run([win, join(BOX, 'wt-rd1'), 'feat/rd1', BLOCK, '--title', 't', '--run-dir', a], { BORK_RUN_DIR: b });
  assert.equal(ledger(win).run_dir, a);

  const env = repo();
  run([env, join(BOX, 'wt-rd2'), 'feat/rd2', BLOCK, '--title', 't'], { BORK_RUN_DIR: b });
  assert.equal(ledger(env).run_dir, b, 'BORK_RUN_DIR alone is used when it exists');

  const gone = repo();
  const r = run([gone, join(BOX, 'wt-rd3'), 'feat/rd3', BLOCK, '--title', 't'], { BORK_RUN_DIR: join(BOX, 'no-such-run') });
  assert.match(r.stdout, /^NEXT/m, 'the dispatch still succeeds');
  assert.equal(ledger(gone).run_dir, '', 'a BORK_RUN_DIR that does not exist is not linked');
});

test('a relative --run-dir is refused with exit 2 before anything is created or sent', () => {
  const R = repo();
  const WT = join(BOX, 'wt-relrd');
  const r = runFail([R, WT, 'feat/relrd', BLOCK, '--title', 't', '--run-dir', 'runs/x']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /needs an absolute path/);
  assert.ok(!existsSync(WT), 'no worktree');
  assert.ok(!ledgerExists(R), 'no ledger');
  assert.doesNotMatch(r.log, /tab create/);
});

test('a reused worktree with a terminal row gets a new id', () => {
  const R = repo();
  const WT = join(BOX, 'wt-terminal');
  hoff(['ledger', 'init', R, 'g']);
  const doc = hoff(['path', WT, 'arch']); // the handoff path is fixed per worktree
  for (const [id, state] of [['1', 'accepted'], ['1b', 'accepted'], ['3', 'abandoned']]) {
    hoff(['ledger', 'add', R, '--id', id, '--title', id, '--handoff', doc, '--state', state]);
  }
  git(R, ['worktree', 'add', '-q', '-b', 'feat/terminal', WT]);
  const before = ledger(R).slices.map((s) => ({ id: s.id, state: s.state, history: s.history }));
  run([R, WT, 'feat/terminal', BLOCK, '--title', 'again']);
  const after = ledger(R).slices;
  assert.equal(after.length, 4);
  assert.equal(after[3].id, '4', 'max(integer ids) + 1, ignoring 1b');
  assert.equal(after[3].state, 'dispatched');
  assert.deepEqual(after.slice(0, 3).map((s) => ({ id: s.id, state: s.state, history: s.history })), before, 'terminal rows are untouched');
});

test('without --id a fresh dispatch reuses the newest non-terminal row for this handoff', () => {
  const R = repo();
  const WT = join(BOX, 'wt-reuserow');
  hoff(['ledger', 'init', R, 'g']);
  const doc = hoff(['path', WT, 'arch']);
  hoff(['ledger', 'add', R, '--id', '1', '--title', 'old', '--handoff', doc, '--state', 'specced']);
  hoff(['ledger', 'add', R, '--id', '2', '--title', 'new', '--handoff', doc, '--state', 'specced']);
  git(R, ['worktree', 'add', '-q', '-b', 'feat/reuserow', WT]);
  run([R, WT, 'feat/reuserow', BLOCK]);
  const l = ledger(R);
  assert.equal(l.slices.length, 2, 'no row was added');
  assert.equal(l.slices.find((s) => s.id === '2').state, 'dispatched');
  assert.equal(l.slices.find((s) => s.id === '1').state, 'specced');
});

// --- one-slice correctives: --verdict without --id ---

// Dispatch once (row 1, dispatched) and mark the builder's results in.
function reported(branch) {
  const R = repo();
  const WT = join(BOX, `wt-${branch.replace('/', '-')}`);
  run([R, WT, branch, BLOCK, '--title', 'one']);
  const doc = hoff(['path', WT, 'arch']);
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  hoff(['ledger', 'set', R, '1', '--state', 'results-ready']);
  return { R, WT, doc };
}

test('a one-slice corrective records --verdict', () => {
  const { R, WT } = reported('feat/c1');
  run([R, WT, 'feat/c1', FIX, '--corrective', '--verdict', 'gates green; review = DO NOT LAND: drag bug (named C3) checkable: lint']);
  const s = row(R, '1');
  assert.deepEqual(s.history.map((h) => h.state), ['specced', 'dispatched', 'results-ready', 'rejected', 'dispatched']);
  assert.equal(s.history[3].verdict, 'gates green; review = DO NOT LAND: drag bug (named C3) checkable: lint');
});

// X1: a review-only verdict without `checkable:` is refused before the brief changes
// or anything is sent (the results-ready arm: 'an unrecordable verdict ...' below).
test('C1c: --corrective --verdict without a checkable tag is refused on a accepted row', () => {
  const { R, WT, doc } = reported('feat/x1-accepted');
  hoff(['ledger', 'set', R, '1', '--state', 'accepted', '--verdict', 'SAFE TO LAND']);
  const before = hoff(['section', 'get', doc, 'Next slice']);
  const ledgerBefore = readFileSync(hoff(['ledger', 'path', R]));
  const r = runFail([R, WT, 'feat/x1-accepted', FIX, '--corrective', '--verdict', 'DO NOT LAND unnamed: x']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /checkable: <tool>/);
  assert.match(r.stderr, /checkable: no/);
  assert.equal(r.log, '', 'nothing was sent and nothing was launched');
  assert.equal(hoff(['section', 'get', doc, 'Next slice']), before, 'Next slice unchanged');
  assert.equal(row(R, '1').state, 'accepted');
  assert.ok(ledgerBefore.equals(readFileSync(hoff(['ledger', 'path', R]))), 'ledger bytes unchanged');
});

test('a corrective without --id applies to the most recently updated row with this handoff', () => {
  const R = repo();
  const WT = join(BOX, 'wt-recent');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/x', WT]);
  hoff(['ledger', 'init', R, 'g']);
  const doc = hoff(['init', WT, 'arch', 'x']);
  finish(doc);
  hoff(['ledger', 'add', R, '--id', '1', '--handoff', doc, '--state', 'results-ready']);
  hoff(['ledger', 'add', R, '--id', '2', '--handoff', doc, '--state', 'results-ready']);
  hoff(['ledger', 'set', R, '1', '--note', 'touched last']); // row 1 is the newest by updated
  run([R, WT, 'feat/x', FIX, '--corrective', '--verdict', 'g2 failed 1/5']);
  assert.equal(row(R, '1').history.at(-2).state, 'rejected');
  assert.equal(row(R, '2').state, 'results-ready', 'the other row is untouched');
});

test('a corrective for a pre-ledger slice adds a row from the doc status, then records the verdict', () => {
  const R = repo();
  const WT = join(BOX, 'wt-backfill');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/backfill', WT]);
  const doc = hoff(['init', WT, 'arch', 'old slice']);
  finish(doc);
  assert.ok(!ledgerExists(R), 'no ledger yet');
  run([R, WT, 'feat/backfill', FIX, '--corrective', '--verdict', 'g3 failed 2/4']);
  const s = row(R, '1');
  assert.equal(s.handoff, doc);
  assert.deepEqual(s.history.map((h) => h.state), ['results-ready', 'rejected', 'dispatched']);
  assert.equal(s.history[1].verdict, 'g3 failed 2/4');
});

test('an unrecordable verdict exits non-zero and sends nothing', () => {
  const { R, WT, doc } = reported('feat/c2');
  const before = hoff(['section', 'get', doc, 'Next slice']);
  const ledgerBefore = readFileSync(hoff(['ledger', 'path', R]));
  const r = runFail([R, WT, 'feat/c2', FIX, '--corrective', '--verdict', 'review = DO NOT LAND: race']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /provenance tag/);
  assert.equal(r.log, '', 'nothing was sent and nothing was launched');
  assert.equal(hoff(['section', 'get', doc, 'Next slice']), before);
  assert.equal(row(R, '1').state, 'results-ready');
  assert.ok(ledgerBefore.equals(readFileSync(hoff(['ledger', 'path', R]))), 'ledger bytes unchanged');
});

// Declared change (decisions.md 10): `rejected` left this table. A verdict on an
// already rejected row is recorded as a note, not refused (see below). Declared
// change (dream 2026-11-13): `accepted` left it too, because a verdict there is a
// later review sending accepted work back (tested above). The other states exit
// 2 with or without --id: they share one case arm, so one row each way. The
// no --id row is terminal, so only the "most recently updated" pick reaches it.
for (const [state, idArgs] of [['merged', []], ['returned', ['--id', '1']]]) {
  test(`--verdict on a ${state} row exits 2 and sends nothing${idArgs.length ? ' (with --id)' : ''}`, () => {
    const { R, WT, doc } = reported(`feat/v-${state}`);
    hoff(['ledger', 'set', R, '1', '--state', state]);
    const before = hoff(['section', 'get', doc, 'Next slice']);
    const r = runFail([R, WT, `feat/v-${state}`, FIX, '--corrective', ...idArgs, '--verdict', 'g2 failed 3/5']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(`\\b${state}\\b`));
    assert.doesNotMatch(r.log, /pane run|tab create/);
    assert.equal(hoff(['section', 'get', doc, 'Next slice']), before);
    assert.equal(row(R, '1').state, state);
  });
}

// --- an already rejected row (decisions.md 10) ---
//
// complete's documented sequence sets `rejected` first and then sends the
// corrective with --verdict; the --past-cap retry repeats the same command on a
// row the refused first call already rejected. Both must go through, with the
// verdict kept as a note and no second rejection.
const rejectedRow = (branch, idArgs) => {
  const R = repo();
  const WT = join(BOX, `wt-${branch.replace('/', '-')}`);
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, branch, BLOCK, '--title', 'rj', ...idArgs]);
  const doc = hoff(['path', WT, 'arch']);
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  const id = idArgs[1] ?? '1';
  hoff(['ledger', 'set', R, id, '--state', 'rejected', '--verdict', 'g1 failed 2/5']);
  return { R, WT, id };
};
for (const idArgs of [['--id', '2'], []]) {
  test(`--verdict on a rejected row is kept as a note and sends, ${idArgs.length ? 'with' : 'without'} --id`, () => {
    const branch = `feat/rj${idArgs.length ? '-id' : ''}`;
    const { R, WT, id } = rejectedRow(branch, idArgs);
    const { log } = run([R, WT, branch, FIX, '--corrective', ...idArgs, '--verdict', 'g2 failed again 3/5']);
    assert.match(log, /^herdr pane run w9:p7 .*Next slice/m, 'the corrective was sent');
    const s = row(R, id);
    assert.equal(s.history.filter((h) => h.state === 'rejected').length, 1, 'no second rejection');
    assert.match(s.note, /g2 failed again 3\/5/, 'the verdict is kept as the note');
    assert.equal(s.state, 'dispatched');
  });
}

test('a round-cap refusal re-run with the same --verdict plus --past-cap succeeds', () => {
  const R = repo();
  const WT = join(BOX, 'wt-capretry');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/capretry', BLOCK, '--id', '6', '--title', 'cap']);
  for (let i = 1; i <= 3; i++) {
    hoff(['ledger', 'set', R, '6', '--state', 'results-ready']);
    run([R, WT, 'feat/capretry', FIX, '--id', '6', '--corrective', '--verdict', `g${i} failed`]);
  }
  hoff(['ledger', 'set', R, '6', '--state', 'results-ready']);
  const args = [R, WT, 'feat/capretry', FIX, '--id', '6', '--corrective', '--verdict', 'g4 failed'];
  const refused = runFail(args);
  assert.match(refused.stderr, /rejected 4 times \(cap 3\)/);
  assert.equal(row(R, '6').state, 'rejected', 'the refused call already recorded the rejection');
  run([...args, '--past-cap', 'user: one more round']);
  const s = row(R, '6');
  assert.equal(s.state, 'dispatched');
  assert.equal(s.history.filter((h) => h.state === 'rejected').length, 4, 'the retry adds no fifth rejection');
  assert.match(s.note, /past round cap \(4 > 3\): user: one more round/, 'the ruling is in the note');
  assert.match(s.note, /corrective verdict: g4 failed/, 'and the verdict is not replaced by it');
});

test('the dispatch env is an allowlist: no run pointer, round cap or session id beyond the test’s own', () => {
  // Replaces the two cases that set an ambient OFFLOAD_ROUND_CAP, OFFLOAD_UNATTENDED_TURN
  // and BORK_RUN_DIR in process.env and checked they did not leak. The env is now
  // built from nothing ambient, and this key list goes red if env() is widened.
  assert.deepEqual(Object.keys(env()).sort(), [
    'AGENT_HANDOFFS_DIR', 'BORKWEB_SKILLS_CONFIG', 'CLAUDE_CODE_SESSION_ID', 'HERDR_ENV',
    'HERDR_WORKSPACE_ID', 'HOME', 'PATH', 'TMPDIR', 'TMUX',
  ]);
});

// --- argument parsing, ledger-less correctives and BORK_RUN_DIR hygiene ---

for (const flag of ['--id', '--title', '--base', '--harness', '--run-dir', '--verdict', '--past-cap']) {
  test(`${flag} as the last argument exits 2 with a usage line instead of looping`, () => {
    const r = spawnSync('bash', [SLICE, join(BOX, 'r'), join(BOX, 'w'), 'b', BLOCK, flag], { encoding: 'utf8', env: env(), timeout: 10000 });
    assert.equal(r.status, 2, `status ${r.status} signal ${r.signal}`);
    assert.match(r.stderr, new RegExp(`${flag} needs a value`));
    assert.match(r.stderr, /Usage: dispatch-slice\.sh/);
  });
}

test('a corrective with --id and no session ledger opens one and records the verdict', () => {
  const R = repo();
  const WT = join(BOX, 'wt-idnoledger');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/idnoledger', WT]);
  const doc = hoff(['init', WT, 'arch', 'old slice']);
  finish(doc);
  assert.ok(!ledgerExists(R), 'no ledger yet');
  run([R, WT, 'feat/idnoledger', FIX, '--corrective', '--id', '5', '--verdict', 'g3 failed 2/4']);
  const s = row(R, '5');
  assert.deepEqual(s.history.map((h) => h.state), ['results-ready', 'rejected', 'dispatched']);
  assert.equal(s.history[1].verdict, 'g3 failed 2/4', 'the verdict was recorded, not dropped');
});

test('a BORK_RUN_DIR whose run.json is done or failed is not linked; a running one is', () => {
  const link = (state) => {
    const d = join(BOX, `run-${state}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'run.json'), JSON.stringify({ schema: 1, state }));
    const R = repo();
    run([R, join(BOX, `wt-rd-${state}`), `feat/rd-${state}`, BLOCK, '--title', 't'], { BORK_RUN_DIR: d });
    return [ledger(R).run_dir, d];
  };
  for (const state of ['done', 'failed']) assert.equal(link(state)[0], '', `${state} run is skipped`);
  const [linked, dir] = link('running');
  assert.equal(linked, dir);
});

test('a fresh dispatch with no BORK_RUN_DIR links no run dir', () => {
  // Replaces 'the dispatch tests ignore an ambient BORK_RUN_DIR' (see the env test above).
  const R = repo();
  run([R, join(BOX, 'wt-ambient'), 'feat/ambient', BLOCK, '--title', 't']);
  assert.equal(ledger(R).run_dir, '');
});

test('the usage line and header document --run-dir and the one-call-without---id limit', () => {
  const r = runFail([]);
  assert.match(r.stderr, /--run-dir/);
  const src = readFileSync(SLICE, 'utf8');
  assert.match(src, /without --id/);
});

test('corrective without a prior handoff is refused', () => {
  const R = repo();
  const r = runFail([R, join(BOX, 'wt-never'), 'feat/never', FIX, '--corrective']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no handoff/);
});

// --- unattended -------------------------------------------------------------
//
// A detached bridge + architect-wake chain instead of the NEXT line, so the run
// continues after the interactive session is gone. The chain is real; the
// `claude` it resumes is the stub, which logs its argv.
test('--unattended arms a detached wake that resumes this architect session when the bridge fires', async () => {
  const R = repo();
  const WT = join(BOX, 'wt-unattended');
  const wakeEnv = { WFR_GRACE: '2', WFR_POLL: '1' };
  const { stdout } = run([R, WT, 'feat/un', BLOCK, '--title', 'un', '--unattended'], wakeEnv);
  assert.match(stdout, /^UNATTENDED: bridge and architect wake armed \(pid \d+\); log \S+\.wake\.log$/m);
  assert.doesNotMatch(stdout, /^NEXT/m);
  const doc = hoff(['path', WT, 'arch']);
  // No builder marker exists (the stubbed pane never ran the launch script), so
  // the bridge reports never-started after the grace period and the wake fires.
  const deadline = Date.now() + 20000;
  let log = '';
  while (Date.now() < deadline) {
    try { log = readFileSync(LOG, 'utf8'); } catch {}
    if (/^claude -p --resume arch /m.test(log)) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.match(log, /^claude -p --resume arch --permission-mode auto/m, 'the architect session was resumed headlessly');
  assert.match(log, /--strict-mcp-config/);
  assert.match(log, /\[unattended wake\]/);
  assert.match(log, /WAITER: never-started/);
  assert.match(log, /--unattended/, 'the wake prompt keeps the run in unattended mode');
  const wakeLog = readFileSync(`${doc}.wake.log`, 'utf8');
  assert.match(wakeLog, /bridge exited 3/);
  assert.match(wakeLog, /architect turn finished/);
});

// A re-armed wake stops the bridge already watching this handoff, and only that one: the match is on
// the handoff path as a whole argument, so a bridge on a sibling whose path merely starts with it lives.
test('--unattended stops the old bridge for this handoff and spares one watching a sibling path', async () => {
  const R = repo();
  const WT = join(BOX, 'wt-bridges');
  hoff(['ledger', 'init', R, 'g']);
  run([R, WT, 'feat/bridges', BLOCK, '--id', '7', '--title', 'bridges']);
  const doc = hoff(['path', WT, 'arch']);
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  hoff(['ledger', 'set', R, '7', '--state', 'rejected', '--verdict', 'review = do not land: x (unnamed) checkable: no']);
  // Decoy bridges: same script name and argv shape as a real one, but they only sleep.
  const fake = join(BOX, 'decoy', 'wait-for-ready.sh');
  mkdirSync(dirname(fake), { recursive: true });
  writeFileSync(fake, 'sleep 600\n');
  const decoy = (path) => {
    const child = spawn('bash', [fake, path, 'builder'], { stdio: 'ignore', detached: true });
    const exited = new Promise((resolve) => child.once('exit', (code, sig) => resolve(sig ?? code)));
    return { child, exited };
  };
  const same = decoy(doc);
  const sibling = decoy(`${doc}.old`);
  await new Promise((r) => setTimeout(r, 300));
  let armed;
  try {
    const { stdout } = run([R, WT, 'feat/bridges', FIX, '--id', '7', '--corrective', '--unattended'], { WFR_GRACE: '2', WFR_POLL: '1' });
    armed = Number(stdout.match(/armed \(pid (\d+)\)/)?.[1]);
    assert.match(stdout, new RegExp(`stopped existing bridge pid ${same.child.pid}\\b`));
    assert.doesNotMatch(stdout, new RegExp(`stopped existing bridge pid ${sibling.child.pid}\\b`));
    assert.equal(await Promise.race([same.exited, new Promise((r) => setTimeout(() => r('alive'), 3000))]), 'SIGTERM');
    assert.equal(sibling.child.exitCode, null, 'the sibling handoff keeps its bridge');
    assert.equal(sibling.child.signalCode, null);
  } finally {
    for (const pid of [same.child.pid, sibling.child.pid, armed]) {
      if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
    }
  }
});

test('--unattended refuses a Codex architect, which cannot be resumed with claude', () => {
  const R = repo();
  const r = runFail([R, join(BOX, 'wt-codex'), 'feat/c', BLOCK, '--unattended'],
    { CLAUDE_CODE_SESSION_ID: '', CODEX_SESSION_ID: '0199-codex' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Codex architect/);
});

test('--unattended refuses an Antigravity architect, which cannot be resumed with claude', () => {
  const R = repo();
  const r = runFail([R, join(BOX, 'wt-agy'), 'feat/agy', BLOCK, '--unattended'],
    { CLAUDE_CODE_SESSION_ID: '', CODEX_SESSION_ID: '', ANTIGRAVITY_CONVERSATION_ID: '13756602-agy' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Antigravity architect/);
});

// --- mechanical freeze: ID-first lines of the block land in Frozen gates ---------
// The freeze runs on a fresh dispatch only, before launch, so a builder that
// finishes fast and runs `ready` already sees the criteria it owes lines for.

const frozenOf = (doc) => readFileSync(doc, 'utf8').match(/^## Frozen gates\n([\s\S]*?)^## /m)[1];
const coverage = (doc) => {
  const r = spawnSync(NODE, [HANDOFF, 'coverage', doc], { encoding: 'utf8', env: env() });
  return { code: r.status, ids: r.stdout.split('\n').filter(Boolean) };
};
const FREEZE_LINES = ['C1: x', '- C2: x', '| C3 | x |', '**C4 x.**', '`C5a`: x', '1. C6: x'];
const NOT_FROZEN = ['see C9 for details', '<!-- C7: single-line comment -->', 'C8: inside a multi-line comment'];
const freezeBlock = (lines = FREEZE_LINES) => ['Execute the freeze slice.', 'Acceptance: one criterion per line, ID first.',
  ...lines, ...NOT_FROZEN.slice(0, 2), '<!--', NOT_FROZEN[2], '-->', 'Gates: none.', ''].join('\n');
const blockFile = (name, text) => { const f = join(BOX, name); writeFileSync(f, text); return f; };

test('a fresh dispatch freezes every ID-first block line verbatim, and freeze and coverage agree', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze');
  run([R, WT, 'feat/freeze', blockFile('freeze-block.md', freezeBlock()), '--title', 'freeze']);
  const doc = hoff(['path', WT, 'arch']);
  const frozen = frozenOf(doc).split('\n');
  for (const line of FREEZE_LINES) assert.ok(frozen.includes(line), `frozen verbatim: ${line}`);
  for (const line of NOT_FROZEN) assert.ok(!frozen.includes(line), `not frozen: ${line}`);
  assert.ok(!frozenOf(doc).includes('C8'), 'nothing inside a multi-line comment is frozen');
  assert.equal(status(doc), 'dispatched');
  // The freeze copy of the parser and handoff.mjs read the same IDs.
  const cov = coverage(doc);
  assert.deepEqual(cov.ids, ['C1', 'C2', 'C3', 'C4', 'C5a', 'C6']);
  assert.equal(cov.code, 4);
});

test('a section that already holds the same IDs is left byte-identical; different IDs refuse the dispatch', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze-keep');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/keep', WT]);
  const doc = hoff(['init', WT, 'arch', 'keep']);
  hoff(['section', 'set', doc, 'Frozen gates', '--text', 'C1: the architect froze this by hand']);
  const before = frozenOf(doc);
  run([R, WT, 'feat/keep', blockFile('keep-block.md', 'Execute it.\nC1: reworded\n')]);
  assert.equal(frozenOf(doc), before, 'identical IDs: nothing written');
  assert.equal(status(doc), 'dispatched');
});

test('a block whose IDs differ from the frozen ones is refused: nothing launched, nothing overwritten', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze-differ');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/differ', WT]);
  const doc = hoff(['init', WT, 'arch', 'differ']);
  hoff(['section', 'set', doc, 'Frozen gates', '--text', 'C1: first slice']);
  const frozen = frozenOf(doc);
  const nextBefore = readFileSync(doc, 'utf8').match(/^## Next slice\n[\s\S]*$/m)[0];
  for (const text of ['Execute it.\nC2: a different slice\n', 'Execute it with no criteria at all.\n']) {
    const r = runFail([R, WT, 'feat/differ', blockFile('differ-block.md', text)]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /new worktree|end the old handoff/);
    assert.doesNotMatch(r.log, /tab create/, 'no builder launched');
    assert.equal(frozenOf(doc), frozen, 'Frozen gates are never cleared or rewritten');
    assert.equal(readFileSync(doc, 'utf8').match(/^## Next slice\n[\s\S]*$/m)[0], nextBefore, 'the old brief was not clobbered');
    assert.equal(status(doc), 'specced');
  }
});

test('--corrective never writes Frozen gates: the warm pane send and the cold re-dispatch', () => {
  const corrective = blockFile('freeze-fix.md', 'Corrective.\nC1: changed wording\nC9: a new ID\n');
  for (const mode of ['warm', 'cold']) {
    const R = repo();
    const WT = join(BOX, `wt-freeze-${mode}`);
    run([R, WT, `feat/fz-${mode}`, blockFile(`fz-${mode}.md`, freezeBlock()), '--title', mode]);
    const doc = hoff(['path', WT, 'arch']);
    if (mode === 'warm') writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`); else rmSync(`${doc}.builder`, { force: true });
    hoff(['status', doc, 'returned']); // results-ready is refused until Gate results covers the frozen IDs
    hoff(['ledger', 'set', R, '1', '--state', 'returned']);
    const before = frozenOf(doc);
    assert.ok(before.includes('C1: x'));
    const { stdout, log } = run([R, WT, `feat/fz-${mode}`, corrective, '--corrective']);
    assert.equal(frozenOf(doc), before, `${mode}: Frozen gates untouched`);
    assert.match(readFileSync(doc, 'utf8'), /## Next slice\n[\s\S]*C9: a new ID/);
    assert.match(mode === 'warm' ? log : stdout, mode === 'warm' ? /pane run w9:p7 .*Next slice/ : /re-dispatching cold/);
  }
});

test('a failed launch restores Frozen gates so a revised block can freeze again', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze-fail');
  const block = freezeBlock([...FREEZE_LINES, 'L1: local: true']);
  const r = runFail([R, WT, 'feat/fz-fail', blockFile('fz-fail.md', block)], { HERDR_STUB_MODE: 'fail-create' });
  assert.notEqual(r.status, 0);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(status(doc), 'specced');
  assert.ok(!/C1: x/.test(frozenOf(doc)), 'the failed dispatch left no criteria behind');
  assert.ok(!/L1: local/.test(frozenOf(doc)), 'the failed dispatch left a local line behind');
  assert.match(frozenOf(doc), /Success criteria, frozen BEFORE results exist/, 'the template comment is kept');
  headLine(doc);
  assert.equal(coverage(doc).code, 0);
  // A revised block then freezes cleanly.
  run([R, WT, 'feat/fz-fail', blockFile('fz-fail2.md', 'Execute.\nC1: revised\n')]);
  assert.match(frozenOf(doc), /^C1: revised$/m);
});

test('the freeze keeps a copy beside the doc, so a criterion the builder deletes from Frozen gates stays owed', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze-copy');
  run([R, WT, 'feat/fz-copy', blockFile('fz-copy.md', 'Execute.\nC1: one\nC2: two\n')]);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(readFileSync(`${doc}.frozen`, 'utf8'), `${frozenOf(doc)}`.replace(/\n*$/, '\n'), 'the copy is the frozen section');
  hoff(['section', 'set', doc, 'Frozen gates', '--text', 'C1: one']); // the builder drops C2
  assert.deepEqual(coverage(doc).ids, ['C1', 'C2'], 'C2 is still owed');
});

test('a failed launch removes the frozen copy it wrote, and a second dispatch keeps the first copy', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze-copy-fail');
  runFail([R, WT, 'feat/fz-cf', blockFile('fz-cf.md', 'Execute.\nC1: one\n')], { HERDR_STUB_MODE: 'fail-create' });
  const doc = hoff(['path', WT, 'arch']);
  assert.ok(!existsSync(`${doc}.frozen`), 'no copy survives a failed launch');
  run([R, WT, 'feat/fz-cf', blockFile('fz-cf2.md', 'Execute.\nC1: revised\n')]);
  const first = readFileSync(`${doc}.frozen`, 'utf8');
  assert.match(first, /^C1: revised$/m);
  hoff(['status', doc, 'specced']);
  run([R, WT, 'feat/fz-cf', blockFile('fz-cf3.md', 'Execute again.\nC1: same ID, new words\n')]);
  assert.equal(readFileSync(`${doc}.frozen`, 'utf8'), first, 'a later dispatch never rewrites the copy');
});

test('a block with no criterion IDs warns once, still launches, and keeps the bridge line last', () => {
  const R = repo();
  const WT = join(BOX, 'wt-freeze-none');
  const { stdout } = run([R, WT, 'feat/fz-none', BLOCK]);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(stdout.split('\n').filter((l) => /warning/i.test(l)).length, 1, stdout);
  assert.equal(status(doc), 'dispatched');
  assert.match(stdout.trim().split('\n').pop(), /^NEXT \(background\):/);
  headLine(doc);
  assert.equal(coverage(doc).code, 0, 'nothing frozen, so ready behaves as before');
});

test('the header documents the freeze and the no-ID warning', () => {
  const head = readFileSync(SLICE, 'utf8').split('\nset -uo pipefail')[0];
  assert.match(head, /Frozen gates/);
  assert.match(head, /no criterion IDs|no IDs/);
});

// [line, is it frozen?] — one table for the ID rule, the comment rule and CRLF.
const ID_TABLE = [
  ['C10: a', true], ['  - C11: indented', true], ['C1a-C2: range', false], ['C12–C13: en dash range', false], ['C3, C5b: list', false], ['C1/C2: slash', false],
  ['C1 and C2: and', false], ['c14: lowercase', false], ['**C15 Diff scope.**', true],
  ['C1: uses `<!--` here', true], ['C2: second', true], ['C3: ends with `-->`', true], ['C4: opener <!-- note', true], ['x -->C5: not an ID line', false],
  ['C6 C7: joined', false], ['C8: last', true],
  // The unclosed opener stays last: any later `-->` would close it.
  ['C1: plain', true], ['- C2: bullet', true], ['<!-- C90: one-line comment -->', false],
  ['<!--', false], ['C91: in a closed multi-line comment', false], ['', false], ['C92: after a blank line inside it', false], ['-->', false],
  ['C3: uses `<!--` here', true], ['C4: opener <!-- note', true], ['C5: closes later -->', true], ['x -->C93: joined onto a closer', false],
  ['C6 C7: joined', false], ['C8; C9: joined', false], ['C10 to C12: range', false], ['C13-C14: range', false], ['C15/C16: slash', false], ['C17 and C18: and', false],
  ['   <!-- C94: indented comment -->', false], ['C19: after', true],
  ['<!-- unclosed', false], ['C95: hidden by the unclosed comment', false], ['', false], ['C20: after the blank line', true], ['', false],
];

test('the freeze copy and handoff.mjs return the same IDs for the same text, LF and CRLF, and the freeze copies each ID line verbatim', () => {
  const verbatim = ID_TABLE.filter(([, frozen]) => frozen).map(([line]) => line);
  const ids = ['C10', 'C11', 'C15', 'C1', 'C2', 'C3', 'C4', 'C8', 'C5', 'C19', 'C20'];
  for (const [name, eol] of [['lf', '\n'], ['crlf', '\r\n']]) {
    const text = ID_TABLE.map(([line]) => `${line}${eol}`).join('');
    const R = repo();
    const WT = join(BOX, `wt-same-ids-${name}`);
    run([R, WT, `feat/same-ids-${name}`, blockFile(`same-ids-${name}.md`, text)]);
    const dispatched = hoff(['path', WT, 'arch']);
    const frozen = frozenOf(dispatched);
    assert.ok(!frozen.includes('\r'), `${name}: no carriage returns are frozen`);
    const lines = frozen.split('\n').filter((l) => l && !l.startsWith('<!-- Success criteria'));
    assert.deepEqual(lines, verbatim, `${name}: the ID lines are copied verbatim`);
    // The same text in a doc the freeze never touched: handoff.mjs's own reading of it.
    const doc = hoff(['init', join(BOX, `wt-same-ids-doc-${name}`), 'arch', 'same ids']);
    hoff(['section', 'set', doc, 'Frozen gates', '--text', text]);
    const frozenIds = [...new Set(lines.map((l) => /C\d+[a-z]?/.exec(l)?.[0]).filter(Boolean))];
    assert.deepEqual(frozenIds, coverage(doc).ids, `${name}: shell freeze and handoff.mjs read the same IDs`);
    assert.deepEqual(coverage(dispatched).ids, ids, `${name}: handoff.mjs reads the frozen copy the same way`);
    assert.deepEqual(frozenIds, ids, name);
  }
});

test('--corrective writes nothing when Frozen gates holds no IDs yet', () => {
  const corrective = blockFile('empty-fix.md', 'Corrective.\nC1: an ID line\nC2: another\n');
  for (const mode of ['warm', 'cold']) {
    const R = repo();
    const WT = join(BOX, `wt-empty-${mode}`);
    run([R, WT, `feat/empty-${mode}`, BLOCK, '--title', mode]);
    const doc = hoff(['path', WT, 'arch']);
    if (mode === 'warm') writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`); else rmSync(`${doc}.builder`, { force: true });
    hoff(['status', doc, 'returned']);
    hoff(['ledger', 'set', R, '1', '--state', 'returned']);
    const before = frozenOf(doc);
    run([R, WT, `feat/empty-${mode}`, corrective, '--corrective']);
    assert.equal(frozenOf(doc), before, `${mode}: Frozen gates untouched`);
    assert.match(readFileSync(doc, 'utf8'), /## Next slice\n[\s\S]*C2: another/);
  }
});

// --- PS-04: a fresh dispatch refuses a run whose decisions.md has an unbacked ruling ---

const BLOCK_C = join(BOX, 'block-criteria.md');
writeFileSync(BLOCK_C, 'Slice 7\nAcceptance:\nC1: first\nC2: second\nGates: G1\n');
const UNBACKED = 'Changes the bar (slice 7): C99';
let rdN = 0;
// A run dir with the files a case needs; `state` writes run.json.
const runDir = ({ decisions, state } = {}) => {
  const d = join(BOX, `rd-${++rdN}`);
  mkdirSync(d, { recursive: true });
  if (decisions !== undefined) writeFileSync(join(d, 'decisions.md'), `# Decisions\n\n${decisions}\n`);
  if (state) writeFileSync(join(d, 'run.json'), JSON.stringify({ schema: 1, state }));
  return d;
};
const noRowDispatched = (R) => assert.ok(!ledger(R).slices.some((s) => s.state === 'dispatched'), 'no row is left dispatched');

// Run a fresh dispatch of slice 7 that must refuse, and check what a refusal leaves behind.
function refused(R, WT, extraArgs = [], extraEnv = {}) {
  const r = runFail([R, WT, 'feat/rl', BLOCK_C, '--id', '7', ...extraArgs], extraEnv);
  assert.equal(r.status, 6);
  assert.match(r.stderr, new RegExp(`^unbacked: ${UNBACKED.replace(/[().]/g, '\\$&')}$`, 'm'));
  assert.equal(r.log, '', 'no launch, no pane send, no stub call');
  assert.doesNotMatch(hoff(['section', 'get', hoff(['path', WT, 'arch']), 'Frozen gates']), /C1:/, 'Frozen gates unchanged');
  noRowDispatched(R);
  return r;
}

test('C8a: --run-dir whose decisions.md holds an unbacked marker for the --id refuses with exit 6', () => {
  const R = repo();
  refused(R, join(BOX, 'wt-rl-a'), ['--run-dir', runDir({ decisions: UNBACKED })]);
});

test('C8b: the run dir may come only from the ledger run_dir link', () => {
  const R = repo();
  hoff(['ledger', 'init', R, 'g', '--run-dir', runDir({ decisions: UNBACKED })]);
  refused(R, join(BOX, 'wt-rl-b'));
});

test('C8c: a live BORK_RUN_DIR is consulted; a done one is not', () => {
  const R = repo();
  refused(R, join(BOX, 'wt-rl-c1'), [], { BORK_RUN_DIR: runDir({ decisions: UNBACKED, state: 'running' }) });
  const R2 = repo();
  const { log } = run([R2, join(BOX, 'wt-rl-c2'), 'feat/rl2', BLOCK_C, '--id', '7'], { BORK_RUN_DIR: runDir({ decisions: UNBACKED, state: 'done' }) });
  assert.match(log, /tab create/, 'a dead run dir’s decisions.md is not consulted');
});

test('C8d/C8e: backed markers, no markers and no decisions.md all dispatch', () => {
  for (const [i, d] of [
    runDir({ decisions: 'Changes the bar (slice 7): C1, C2\nChanges the bar (slice 8): C99' }),
    runDir({ decisions: 'A ruling with no marker line.' }),
    runDir({}),
  ].entries()) {
    const R = repo();
    const { log } = run([R, join(BOX, `wt-rl-d${i}`), `feat/rl-d${i}`, BLOCK_C, '--id', '7', '--run-dir', d]);
    assert.match(log, /tab create/, `case ${i}`);
    assert.equal(row(R, '7').state, 'dispatched');
  }
});

test('C8f: --corrective never runs rulings', () => {
  const R = repo();
  const d = runDir({ decisions: UNBACKED });
  const WT = join(BOX, 'wt-rl-f');
  hoff(['ledger', 'init', R, 'g', '--run-dir', runDir({})]);
  run([R, WT, 'feat/rl-f', BLOCK, '--id', '7']);
  const doc = hoff(['path', WT, 'arch']);
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  hoff(['ledger', 'set', R, '7', '--state', 'rejected', '--verdict', 'g1 failed 1/2']);
  const l = JSON.parse(hoff(['ledger', 'show', R]));
  writeFileSync(hoff(['ledger', 'path', R]), JSON.stringify({ ...l, run_dir: d }));
  const { log } = run([R, WT, 'feat/rl-f', FIX, '--id', '7', '--corrective']);
  assert.match(readFileSync(doc, 'utf8'), /## Next slice\n[\s\S]*blocker B1 token leak/);
  assert.match(log, /pane run w9:p7/);
});

test('C8g/C23: the rulings child gets an allowlisted env and its exit code passes through', () => {
  const canary = join(BOX, 'canary.cjs');
  const trace = join(BOX, 'canary.log');
  rmSync(trace, { force: true });
  writeFileSync(canary, `require('fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv) + '\\n');\n`);
  const R = repo();
  const r = refused(R, join(BOX, 'wt-rl-g'), ['--run-dir', runDir({ decisions: UNBACKED })], { NODE_OPTIONS: `--require ${canary}` });
  assert.equal(r.status, 6);
  const seen = existsSync(trace) ? readFileSync(trace, 'utf8') : '';
  assert.ok(seen.includes('handoff.mjs'), 'the canary fires in the children that inherit NODE_OPTIONS');
  assert.doesNotMatch(seen, /rulings/, 'but not in the rulings child');
});

// --- PS-03: a fresh dispatch records the slice's base commit and ref in the handoff ---

const fm = (doc, key) => new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(readFileSync(doc, 'utf8').split('\n## ')[0])?.[1];
const baseRepo = () => {
  const R = repo();
  git(R, ['branch', 'trunk']);
  return R;
};
const tip = (dir, ref = 'HEAD') => git(dir, ['rev-parse', ref]);

test('C3a/C19a: --base <branch> on a created worktree records the resolved sha and the full ref; advancing the branch changes nothing', () => {
  const R = baseRepo();
  const want = tip(R, 'trunk');
  const WT = join(BOX, 'wt-b-a');
  run([R, WT, 'feat/b-a', BLOCK, '--base', 'trunk']);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(fm(doc, 'base'), want);
  assert.match(want, /^[0-9a-f]{40}$/);
  assert.equal(fm(doc, 'base_ref'), 'refs/heads/trunk');
  git(R, ['commit', '-q', '--allow-empty', '-m', 'trunk moves']);
  git(R, ['branch', '-f', 'trunk', 'HEAD']);
  assert.equal(fm(doc, 'base'), want, 'the recorded sha does not follow the branch');
});

test('C3b: a created worktree without --base records the repo HEAD sha and its branch ref', () => {
  const R = baseRepo();
  const want = tip(R);
  const WT = join(BOX, 'wt-b-b');
  run([R, WT, 'feat/b-b', BLOCK]);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(fm(doc, 'base'), want);
  assert.equal(fm(doc, 'base_ref'), 'refs/heads/main');
});

test('C3c: a reused worktree with --base records the resolved sha', () => {
  const R = baseRepo();
  const WT = join(BOX, 'wt-b-c');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/b-c', WT]);
  run([R, WT, 'feat/b-c', BLOCK, '--base', 'trunk']);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(fm(doc, 'base'), tip(R, 'trunk'));
  assert.equal(fm(doc, 'base_ref'), 'refs/heads/trunk');
});

test('C3d: a reused worktree without --base writes no base and no base_ref, never a guess', () => {
  const R = baseRepo();
  const WT = join(BOX, 'wt-b-d');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/b-d', WT]);
  git(WT, ['commit', '-q', '--allow-empty', '-m', 'work']);
  run([R, WT, 'feat/b-d', BLOCK]);
  const doc = hoff(['path', WT, 'arch']);
  assert.equal(fm(doc, 'base'), undefined);
  assert.equal(fm(doc, 'base_ref'), undefined);
});

test('C19a: a --base that is a sha or a tag records base but no base_ref', () => {
  const R = baseRepo();
  git(R, ['tag', 'v1']);
  for (const [i, ref] of [tip(R), 'v1'].entries()) {
    const WT = join(BOX, `wt-b-ref${i}`);
    run([R, WT, `feat/b-ref${i}`, BLOCK, '--base', ref]);
    const doc = hoff(['path', WT, 'arch']);
    assert.equal(fm(doc, 'base'), tip(R), ref);
    assert.equal(fm(doc, 'base_ref'), undefined, ref);
  }
});

test('C3e: --corrective, warm or cold, leaves base and base_ref byte-identical', () => {
  const R = baseRepo();
  const WT = join(BOX, 'wt-b-e');
  run([R, WT, 'feat/b-e', BLOCK, '--id', '1', '--base', 'trunk']);
  const doc = hoff(['path', WT, 'arch']);
  const before = [fm(doc, 'base'), fm(doc, 'base_ref')];
  git(R, ['branch', '-f', 'trunk', 'HEAD']);
  git(R, ['commit', '-q', '--allow-empty', '-m', 'main moves']);
  writeFileSync(`${doc}.builder`, `${liveBuilder()}\n`);
  finish(doc);
  hoff(['ledger', 'set', R, '1', '--state', 'rejected', '--verdict', 'g1 failed 1/2']);
  run([R, WT, 'feat/b-e', FIX, '--id', '1', '--corrective']);
  assert.deepEqual([fm(doc, 'base'), fm(doc, 'base_ref')], before, 'warm');
  rmSync(`${doc}.builder`, { force: true });
  hoff(['ledger', 'set', R, '1', '--state', 'rejected', '--verdict', 'g1 failed 1/2']);
  run([R, WT, 'feat/b-e', FIX, '--id', '1', '--corrective']);
  assert.deepEqual([fm(doc, 'base'), fm(doc, 'base_ref')], before, 'cold');
});

test('C3f: a --base that does not resolve to a commit is never written', () => {
  const R = baseRepo();
  for (const [i, bad] of ['no-such-branch', '--output=/nope'].entries()) {
    const WT = join(BOX, `wt-b-f${i}`);
    const r = runFail([R, WT, `feat/b-f${i}`, BLOCK, '--base', bad]);
    assert.notEqual(r.status, 0, bad);
    assert.equal(r.log, '', 'nothing was launched');
    const doc = hoff(['path', WT, 'arch']);
    assert.ok(!existsSync(doc) || fm(doc, 'base') === undefined, bad);
  }
  const WT = join(BOX, 'wt-b-f-reused');
  git(R, ['worktree', 'add', '-q', '-b', 'feat/b-f-reused', WT]);
  const r = runFail([R, WT, 'feat/b-f-reused', BLOCK, '--base', 'no-such-branch']);
  assert.notEqual(r.status, 0);
  assert.equal(r.log, '');
});

test('K4: a refused freeze leaves base and base_ref exactly as they were', () => {
  const R = baseRepo();
  const WT = join(BOX, 'wt-k4');
  run([R, WT, 'feat/k4', BLOCK_C, '--id', '1', '--base', 'trunk']);
  const doc = hoff(['path', WT, 'arch']);
  const before = readFileSync(doc, 'utf8').split('\n## ')[0];
  assert.match(before, /^base: [0-9a-f]{40}$/m);
  git(R, ['commit', '-q', '--allow-empty', '-m', 'main moves']);
  const other = join(BOX, 'block-other-ids.md');
  writeFileSync(other, 'Other slice\nAcceptance:\nC7: different criterion\n');
  const r = runFail([R, WT, 'feat/k4', other, '--id', '1', '--base', 'main']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Frozen gates .* already hold criteria/);
  assert.equal(r.log, '', 'nothing was launched');
  assert.equal(readFileSync(doc, 'utf8').split('\n## ')[0], before, 'the frontmatter is byte-identical');
});

// --- AT-02: local gate lines are frozen beside the criteria ---------------------------
// A local gate is `L<n>: local: <command>`. The freeze copies a block's local lines verbatim into
// Frozen gates, refuses a malformed one before anything launches, and handoff.mjs's `ready` runs them.
// The freeze keeps its own copy of the parser; the table below runs one set of lines through both.

const spawnEnv = (extra = {}) => ({ ...env(), ...extra });
const localsOf = (doc) => frozenOf(doc).split('\n').filter((l) => /local\s*:/.test(l) && !/^\s*(?:[-*]\s+)?C\d/.test(l));

// [name, line, runs?]. Every command appends the row's label to a file, so what ran is visible.
const LOCAL_TABLE = [
  ['plain', 'L1: local: CMD', true],
  ['dash list marker', '- L2: local: CMD', true],
  ['star list marker', '* L3: local: CMD', true],
  ['numbered', '1. L4: local: CMD', true],
  ['indented', '   L5: local: CMD', true],
  ['spaces around the colons', 'L6 : local : CMD', true],
  ['trailing spaces are not part of the command', 'L7: local: CMD   ', true],
  ['a criterion line that says local:', 'C20: local: CMD', false],
  ['a criterion line with a dash list', '- C21 local: CMD', false],
  ['an ID with no local marker', 'L8: CMD', false],
  ['a mid-line mention', 'see L9: local: CMD', false],
  ['a one-line comment', '<!-- L10: local: CMD -->', false],
  ['a lowercase id', 'l11: local: CMD', false],
];
const labeled = (out) => LOCAL_TABLE.map(([, line], i) => line.replace('CMD', `echo row${i} >> ${out}/ran`));

function blockWith(lines) { return `Execute the slice.\nAcceptance:\nC1: x\n${lines.join('\n')}\nGates: none\n`; }

test('C1b: the freeze copy and handoff.mjs read the same local lines (table, with a comment, an unclosed opener and CRLF)', () => {
  for (const crlf of [false, true]) {
    const out = join(BOX, `lt-${crlf ? 'crlf' : 'lf'}`);
    mkdirSync(out, { recursive: true });
    const lines = [...labeled(out), '<!-- unclosed', `L12: local: echo row-hidden >> ${out}/ran`, '', `L13: local: echo row-after >> ${out}/ran`];
    const text = blockWith(lines);
    const R = repo();
    const WT = join(BOX, `wt-lt-${crlf ? 'crlf' : 'lf'}`);
    run([R, WT, `feat/lt-${crlf ? 'crlf' : 'lf'}`, blockFile(`lt-block-${crlf}.md`, crlf ? text.replace(/\n/g, '\r\n') : text)]);
    const doc = hoff(['path', WT, 'arch']);
    const frozenRows = localsOf(doc).map((l) => /echo (row[\w-]+)/.exec(l)?.[1]);
    // handoff.mjs side: the same lines as Frozen gates in a doc over a real repo; every gate it runs appends its label.
    const R2 = repo();
    const other = hoff(['init', R2, 'arch', 'lt']);
    hoff(['section', 'set', other, 'Frozen gates', '--text', text.replace(/\n/g, crlf ? '\r\n' : '\n')]);
    // C20 and C21 are criterion lines that merely say `local:`, so they need Gate results lines like any criterion.
    hoff(['section', 'append', other, 'Gate results', '--text', `Head: ${git(R2, ['rev-parse', 'HEAD'])}\nC1: MET\nC20: MET\nC21: MET`]);
    const r = spawnSync(NODE, [HANDOFF, 'ready', other], { encoding: 'utf8', env: spawnEnv() });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(out, 'ran')), 'ready ran no local gate');
    const ran = readFileSync(join(out, 'ran'), 'utf8').trim().split('\n');
    assert.deepEqual(frozenRows, ran, `freeze and ready disagree (crlf=${crlf})`);
    assert.deepEqual(ran, ['row0', 'row1', 'row2', 'row3', 'row4', 'row5', 'row6', 'row-after']);
    rmSync(join(out, 'ran'), { force: true });
  }
});

// [name, lines, near-miss line the refusal must name]. An empty or repeated line is not
// checked in stderr: the syntax hint already prints `L1: local:`.
const MALFORMED = [
  ['empty command', ['L1: local:']],
  ['spaces only', ['L1: local:    ']],
  ['duplicate id, same command', ['L1: local: true', 'L1: local: true']],
  ['duplicate id, different commands', ['L1: local: true', 'L1: local: echo again']],
  ['no colon after local', ['L1: local true']],
  ...[['decorated id', '**L1**: local: make'], ['backticked line', '`L1: local: make`'], ['table row', '| L1: local: make |'],
    ['bold list form', '- **L1: local:** make'], ['Local in another case', 'L1: Local: make']].map(([name, line]) => [name, [line], line]),
];

test('C1b/C1g/C1h/K1: the freeze and handoff.mjs refuse the same malformed lines; the freeze names a near-miss line, launches nothing and leaves Frozen gates untouched', () => {
  for (const [i, [what, lines, named]] of MALFORMED.entries()) {
    const R = repo();
    const WT = join(BOX, `wt-bad-${i}`);
    git(R, ['worktree', 'add', '-q', '-b', `feat/bad-${i}`, WT]);
    const doc = hoff(['init', WT, 'arch', what]);
    const before = frozenOf(doc);
    const r = runFail([R, WT, `feat/bad-${i}`, blockFile(`bad-${i}.md`, blockWith(lines))]);
    assert.notEqual(r.status, 0, `${what}: the freeze must refuse`);
    if (named) assert.ok(r.stderr.includes(named), `${what}: the refusal names the line: ${r.stderr}`);
    assert.doesNotMatch(r.log, /tab create/, `${what}: nothing launched`);
    assert.equal(frozenOf(doc), before, `${what}: Frozen gates untouched`);
    const R2 = repo();
    const other = hoff(['init', R2, 'arch', 'bad']);
    hoff(['section', 'set', other, 'Frozen gates', '--text', blockWith(lines)]);
    hoff(['section', 'append', other, 'Gate results', '--text', `Head: ${git(R2, ['rev-parse', 'HEAD'])}\nC1: MET`]);
    const q = spawnSync(NODE, [HANDOFF, 'ready', other], { encoding: 'utf8', env: spawnEnv() });
    assert.notEqual(q.status, 0, `${what}: ready must refuse`);
  }
});

test('C2a: a fresh dispatch copies every local line verbatim beside the criterion lines', () => {
  const R = repo();
  const WT = join(BOX, 'wt-lcopy');
  const lines = ['L1: local: node --test a.mjs', '- L2: local: uv run scripts/validate-skills.py --strict'];
  run([R, WT, 'feat/lcopy', blockFile('lcopy.md', blockWith(lines))]);
  const doc = hoff(['path', WT, 'arch']);
  const frozen = frozenOf(doc).split('\n');
  for (const l of ['C1: x', ...lines]) assert.ok(frozen.includes(l), `frozen verbatim: ${l}`);
  assert.deepEqual(coverage(doc).ids, ['C1'], 'a local line is not a criterion');
});

test('C2b: a block with local lines and no criterion IDs still freezes the local lines', () => {
  const R = repo();
  const WT = join(BOX, 'wt-lonly');
  const { stdout } = run([R, WT, 'feat/lonly', blockFile('lonly.md', 'Execute it.\nL1: local: true\n')]);
  const doc = hoff(['path', WT, 'arch']);
  assert.ok(frozenOf(doc).split('\n').includes('L1: local: true'));
  assert.doesNotMatch(stdout, /warning/i, 'a block with a local gate is not a block with nothing frozen');
});

test('C2c: --corrective never changes Frozen gates, local lines included', () => {
  const R = repo();
  const WT = join(BOX, 'wt-lcorr');
  run([R, WT, 'feat/lcorr', blockFile('lcorr.md', blockWith(['L1: local: true']))]);
  const doc = hoff(['path', WT, 'arch']);
  rmSync(`${doc}.builder`, { force: true });
  hoff(['status', doc, 'returned']);
  hoff(['ledger', 'set', R, '1', '--state', 'returned']);
  const before = frozenOf(doc);
  run([R, WT, 'feat/lcorr', blockFile('lcorr-fix.md', 'Corrective.\nC1: x\nL1: local: exit 9\nL2: local: true\n'), '--corrective']);
  assert.equal(frozenOf(doc), before);
});

test('C2d: a second fresh dispatch with the same block leaves Frozen gates byte-identical', () => {
  const R = repo();
  const WT = join(BOX, 'wt-lagain');
  const block = blockFile('lagain.md', blockWith(['L1: local: true']));
  run([R, WT, 'feat/lagain', block]);
  const doc = hoff(['path', WT, 'arch']);
  const before = frozenOf(doc);
  rmSync(`${doc}.builder`, { force: true });
  run([R, WT, 'feat/lagain', block]);
  assert.equal(frozenOf(doc), before);
  assert.equal(frozenOf(doc).split('\n').filter((l) => l.startsWith('L1:')).length, 1, 'no duplicated local line');
});

test('C2e: the same criterion IDs with different local lines refuse the dispatch', () => {
  const R = repo();
  const WT = join(BOX, 'wt-ldiff');
  run([R, WT, 'feat/ldiff', blockFile('ldiff.md', blockWith(['L1: local: true']))]);
  const doc = hoff(['path', WT, 'arch']);
  rmSync(`${doc}.builder`, { force: true });
  const before = frozenOf(doc);
  const r = runFail([R, WT, 'feat/ldiff', blockFile('ldiff2.md', blockWith(['L1: local: exit 9']))]);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.log, /tab create/, 'nothing launched');
  assert.equal(frozenOf(doc), before);
});

test('C9h: the dispatch-slice.sh header documents freezing local lines', () => {
  const head = readFileSync(SLICE, 'utf8').split('\nset -uo pipefail')[0];
  assert.match(head, /local: <command>/);
  assert.match(head, /malformed|empty command/);
});
