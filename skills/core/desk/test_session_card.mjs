// test_session_card.mjs — the Stop/SessionEnd hook that keeps one waystone card per agent session (session-card.mjs).
// A stub `waystone` appends each call's argv to a log; BORK_SESSION_CARD_SYNC=1 makes the hook write inline.
import assert from 'node:assert';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOOK = join(import.meta.dirname, 'session-card.mjs');
const SID = '0f1e2d3c-aaaa-bbbb-cccc-1234567890ab';

function box() {
  const root = mkdtempSync(join(tmpdir(), 'session-card-'));
  const log = join(root, 'calls.log');
  const stub = join(root, 'waystone');
  writeFileSync(stub, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
  chmodSync(stub, 0o755);
  const repo = join(root, 'my-repo');
  mkdirSync(repo);
  spawnSync('git', ['init', '-q', '-b', 'feature/x', repo]);
  const transcript = join(root, 't.jsonl');
  writeFileSync(transcript, [
    { type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>x</local-command-caveat>' } },
    { type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name><command-args></command-args>' } },
    { type: 'user', message: { role: 'user', content: 'Fix the login bug' } },
    { type: 'assistant', message: { model: 'claude-opus-5-5', content: [] } },
    { type: 'assistant', message: { model: '<synthetic>', content: [] } },
  ].map((o) => JSON.stringify(o)).join('\n'));
  const env = { PATH: process.env.PATH, HOME: root, WAYSTONE_BIN: stub, AGENT_HANDOFFS_DIR: join(root, 'h'), BORK_SESSION_CARD_SYNC: '1' };
  return { root, log, stub, repo, transcript, env };
}

const hook = (b, input, extra = {}) => spawnSync(process.execPath, [HOOK], {
  input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { ...b.env, ...extra }, timeout: 10_000,
});
const calls = (b) => (existsSync(b.log) ? readFileSync(b.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const opt = (argv, name) => argv[argv.indexOf(name) + 1];
const labels = (argv) => Object.fromEntries(argv.flatMap((a, i) => (argv[i - 1] === '--label' ? [a.split(/=(.*)/s).slice(0, 2)] : [])));
const stop = (b, extra = {}) => ({ session_id: SID, transcript_path: b.transcript, cwd: b.repo, hook_event_name: 'Stop', ...extra });

test('each Stop updates one in-progress card per session with repo, branch, model and turn count; SessionEnd marks it done', () => {
  const b = box();
  for (const r of [hook(b, stop(b)), hook(b, stop(b, { last_assistant_message: 'Fixed it.\nMore detail.' }))]) {
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  }
  const [one, two] = calls(b);
  assert.deepEqual(one.slice(0, 6), ['card', 'sessions/my-repo', '--source', 'bork-session', '--source-ref', `claude:${SID}`]);
  assert.equal(opt(one, '--asked'), 'Fix the login bug', 'the first prompt the person typed; caveats and a bare /clear are skipped');
  assert.equal(opt(one, '--status'), 'in-progress');
  assert.match(opt(one, '--did'), /^Active after 1 turn, from .+\nModels: claude-opus-5-5\.$/);
  assert.match(opt(two, '--did'), /^Active after 2 turns, .+\nModels: claude-opus-5-5\.\nLast reply: Fixed it\.$/);
  assert.equal(opt(one, '--branch'), 'feature/x');
  assert.ok(opt(one, '--repo').endsWith('/my-repo'));
  assert.deepEqual(labels(two), { session: 'claude:0f1e2d3c', 'session-id': SID, harness: 'claude', model: 'claude-opus-5-5' });
  assert.deepEqual(two.slice(-3), ['--name', 'general', '--json']);
  const end = hook(b, { ...stop(b), hook_event_name: 'SessionEnd' });
  assert.equal(end.status, 0);
  const last = calls(b).at(-1);
  const state = join(b.root, 'h', 'sessions', `claude-${SID}.json`);
  assert.equal(opt(last, '--status'), 'done');
  assert.equal(opt(last, '--proof-file'), state);
  assert.match(opt(last, '--did'), /^Ended after 2 turns/);
  const st = JSON.parse(readFileSync(state, 'utf8'));
  assert.equal(st.turns, 2);
  assert.ok(st.ended_at);
  assert.deepEqual(st.models, ['claude-opus-5-5']);
});

test('a Codex session takes the model from the hook input and links the live run named by BORK_RUN_DIR', () => {
  const b = box();
  const run = join(b.root, 'runs', '2026-12-04-x-ab12');
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, 'run.json'), JSON.stringify({ id: '2026-12-04-x-ab12', state: 'running' }));
  const codexT = join(b.root, '.codex', 'sessions', 'r.jsonl');
  mkdirSync(join(b.root, '.codex', 'sessions'), { recursive: true });
  writeFileSync(codexT, `${JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for x' }, { type: 'input_text', text: 'Run the tests' }] } })}\n`);
  const r = hook(b, { session_id: SID, transcript_path: codexT, cwd: b.root, hook_event_name: 'Stop', model: 'gpt-6.1-sol' }, { BORK_RUN_DIR: run });
  assert.equal(r.status, 0);
  const [c] = calls(b);
  assert.equal(c[1], 'sessions/other', 'outside a git repo');
  assert.equal(opt(c, '--source-ref'), `codex:${SID}`);
  assert.equal(opt(c, '--asked'), 'Run the tests');
  assert.ok(!c.includes('--repo') && !c.includes('--branch'));
  assert.deepEqual(labels(c), { session: 'codex:0f1e2d3c', 'session-id': SID, harness: 'codex', model: 'gpt-6.1-sol', run: '2026-12-04-x-ab12' });
});

test('off switches, a missing session id, bad input and no waystone write nothing and still exit 0 silently', () => {
  const b = box();
  for (const extra of [{ BORK_SESSION_CARD: '0' }, { WAYSTONE_READONLY: '1' }, { WAYSTONE_BRIDGE: '0' }, { WAYSTONE_BIN: join(b.root, 'nowhere') }]) {
    const r = hook(b, stop(b), extra);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], JSON.stringify(extra));
  }
  for (const input of ['not json', JSON.stringify({ hook_event_name: 'Stop' })]) {
    const r = hook(b, input);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  }
  assert.deepEqual(calls(b), []);
  assert.ok(!existsSync(join(b.root, 'h', 'sessions', `claude-${SID}.json`)), 'no state file when the hook is off');
});

test('without the sync switch the write happens in a detached child after the hook has exited', async () => {
  const b = box();
  const { BORK_SESSION_CARD_SYNC, ...env } = b.env;
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(stop(b)), encoding: 'utf8', env, timeout: 10_000 });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  const until = Date.now() + 5000;
  while (!calls(b).length && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
  assert.equal(calls(b).length, 1);
  assert.equal(calls(b)[0][0], 'card');
});

test('the card keeps its first channel when the cwd moves to another repo or out of one, and SessionEnd still marks it done', () => {
  const b = box();
  const other = join(b.root, 'second-repo');
  mkdirSync(other);
  spawnSync('git', ['init', '-q', '-b', 'main', other]);
  for (const cwd of [b.repo, other, b.root]) assert.equal(hook(b, stop(b, { cwd })).status, 0);
  assert.equal(hook(b, { ...stop(b, { cwd: other }), hook_event_name: 'SessionEnd' }).status, 0);
  const all = calls(b);
  assert.deepEqual(all.map((c) => c[1]), Array(4).fill('sessions/my-repo'), 'waystone refuses a source card that changes channel');
  assert.equal(opt(all.at(-1), '--status'), 'done');
  assert.equal(opt(all[1], '--branch'), 'main', 'repo and branch still follow the cwd');
});

test('the model comes from the assistant record, never from a tool input that names a model', () => {
  const b = box();
  writeFileSync(b.transcript, `${JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { description: 'x', prompt: 'y', model: 'haiku' } }] } })}\n`);
  hook(b, stop(b));
  const [c] = calls(b);
  assert.equal(labels(c).model, 'claude-opus-5-5');
  assert.match(opt(c, '--did'), /Models: claude-opus-5-5\.$/);
});

test('a BORK_RUN_DIR whose run is done, failed or unreadable adds no run label', () => {
  const b = box();
  for (const body of [{ id: 'old-run', state: 'done' }, { id: 'old-run', state: 'failed' }, 'not json']) {
    const run = mkdtempSync(join(b.root, 'run-'));
    writeFileSync(join(run, 'run.json'), typeof body === 'string' ? body : JSON.stringify(body));
    hook(b, stop(b), { BORK_RUN_DIR: run });
    assert.equal(labels(calls(b).at(-1)).run, undefined, JSON.stringify(body));
  }
});

test('git and waystone see only allowlisted variables: a session GIT_DIR does not change the branch, and secrets stay out', () => {
  const b = box();
  const elsewhere = join(b.root, 'elsewhere');
  spawnSync('git', ['init', '-q', '-b', 'other-branch', elsewhere]);
  writeFileSync(b.stub, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(b.log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nrequire('node:fs').writeFileSync(${JSON.stringify(join(b.root, 'env.json'))}, JSON.stringify(Object.keys(process.env)));\n`);
  const hostile = { GIT_DIR: join(elsewhere, '.git'), GITHUB_TOKEN: 'secret', NODE_OPTIONS: '--no-warnings', WAYSTONE_PROFILE: 'p', WAYSTONE_BOARD: 'other' };
  assert.equal(hook(b, stop(b), hostile).status, 0);
  assert.equal(opt(calls(b)[0], '--branch'), 'feature/x');
  const keys = JSON.parse(readFileSync(join(b.root, 'env.json'), 'utf8')).filter((k) => !['__CF_USER_TEXT_ENCODING', 'PWD', 'SHLVL', '_'].includes(k));
  assert.deepEqual(keys.filter((k) => !['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'WAYSTONE_HOME'].includes(k)), []);
});

test('a refused stop that fires Stop again counts one turn, and a late Stop write after SessionEnd is skipped', async () => {
  const b = box();
  hook(b, stop(b));
  hook(b, stop(b, { stop_hook_active: true }));
  assert.match(opt(calls(b).at(-1), '--did'), /^Active after 1 turn,/);
  const { write } = await import('./session-card.mjs');
  const st = join(b.root, 'h', 'sessions', `claude-${SID}.json`);
  writeFileSync(st, JSON.stringify({ ended_at: '2026-12-04T00:00:00Z' }));
  const before = calls(b).length;
  write(b.stub, ['card', 'sessions/my-repo', '--status', 'in-progress'], b.env, st);
  assert.equal(calls(b).length, before, 'the in-progress write is dropped once the session ended');
  write(b.stub, ['card', 'sessions/my-repo', '--status', 'done'], b.env, st);
  assert.equal(calls(b).length, before + 1);
});

test('headless and eval sessions are skipped by default unless BORK_SESSION_CARD_HEADLESS=1', async () => {
  const b = box();
  assert.equal(hook(b, stop(b), { CLAUDE_CODE_ENTRYPOINT: 'print' }).status, 0);
  assert.equal(hook(b, stop(b), { BORK_EVAL: '1' }).status, 0);
  assert.equal(hook(b, stop(b, { headless: true })).status, 0);
  assert.equal(calls(b).length, 0);
  assert.equal(hook(b, stop(b), { CLAUDE_CODE_ENTRYPOINT: 'print', BORK_SESSION_CARD_HEADLESS: '1' }).status, 0);
  assert.equal(calls(b).length, 1);
});
