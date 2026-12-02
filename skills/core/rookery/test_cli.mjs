// test_cli.mjs — the CLI surface: builder refusal, resolve's actor rule, waits, help, usage errors and link.
import assert from 'node:assert';
import { lstatSync, mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { call, INIT, mcpSession, newRook, rk, rkAsync, sleep } from './testkit.mjs';

const card = (b, ...flags) => rk(b, ['card', 'cards/demo', '--status', 'needs-decision', '--asked', 'a', '--did', 'd', '--question', 'Which one?', '--option', 'A=first', '--option', 'B=second', '--recommendation', 'A', ...flags, '--json']).json().message.id;

test('every write verb fails with builder_refused when OFFLOAD_HANDOFF is set', async () => {
  const b = newRook();
  const root = rk(b, ['post', 'c/x', 'seed']).out.trim();
  const task = rk(b, ['tasks', 'create', 'ci', 'seed task']).out.trim();
  const asked = card(b);
  const schemaFile = join(b.root, 'schema.json');
  writeFileSync(schemaFile, '{"type":"object"}');
  const eventsBefore = rk(b, ['events', '--json']).out;
  const writes = [
    ['post', 'c/x', 'hi'], ['reply', root, 'hi'], ['edit', root, 'hi'], ['delete', root], ['react', root, '+1'], ['label', root, 'k=v'],
    ['card', 'cards/demo', '--status', 'in-progress', '--asked', 'a', '--did', 'd'], ['resolve', asked, '--answer', 'A', '--as', 'user'],
    ['tasks', 'create', 'ci', 'x'], ['tasks', 'claim', task], ['tasks', 'run', task, '--', 'true'], ['tasks', 'renew', task], ['tasks', 'release', task],
    ['tasks', 'complete', task, '--run', 'true'], ['tasks', 'fail', task, 'why'], ['tasks', 'block', task, 'why'], ['tasks', 'unblock', task],
    ['tasks', 'reopen', task], ['tasks', 'cancel', task, 'why'], ['tasks', 'assign', task, 'someone'], ['tasks', 'needs', task, '--none'],
    ['schemas', 'create', 'x@1', '--file', schemaFile], ['watch', '--once'],
  ];
  const builder = { OFFLOAD_HANDOFF: join(b.root, 'handoff.md') };
  for (const args of writes) {
    const r = rk(b, [...args, '--json'], builder);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.errJson().reason, 'builder_refused', args.join(' '));
  }
  assert.equal(rk(b, ['events', '--json']).out, eventsBefore, 'nothing was written');
  for (const args of [['read', 'c/x'], ['inbox'], ['brief'], ['events'], ['tasks', 'list'], ['whoami']]) assert.equal(rk(b, args, builder).code, 0, args.join(' '));

  const mcp = await mcpSession(b, [
    INIT(),
    call(2, 'rookery_post', { channel: 'c/x', text: 'hi' }), call(3, 'rookery_card', { channel: 'cards/demo', status: 'in-progress', asked: 'a', did: 'd' }),
    call(4, 'rookery_resolve', { id: asked, answer: 'A', as: 'user' }), call(5, 'rookery_tasks', { op: 'create', channel: 'ci', text: 'x' }),
    call(6, 'rookery_tasks', { op: 'claim', id: task }), call(7, 'rookery_read', { channel: 'c/x' }), call(8, 'rookery_brief', {}),
    call(9, 'rookery_inbox', {}), call(10, 'rookery_events', {}), call(11, 'rookery_tasks', { op: 'list' }),
  ], builder);
  const byId = Object.fromEntries(mcp.replies.map((r) => [r.id, r.result]));
  for (const id of [2, 3, 4, 5, 6]) assert.deepEqual([byId[id].isError, byId[id].content[0].text.split(':')[0]], [true, 'builder_refused'], `tool ${id}`);
  for (const id of [7, 8, 9, 10, 11]) assert.equal(byId[id].isError, false, `read tool ${id}`);
  assert.equal(rk(b, ['events', '--json']).out, eventsBefore, 'MCP wrote nothing either');
});

test('resolve by a non-user actor needs an explicit --as, through the CLI and through MCP', async () => {
  const b = newRook();
  const one = card(b);
  const two = card(b);
  const cli = rk(b, ['resolve', one, '--answer', 'A', '--json']);
  assert.equal(cli.errJson().reason, 'as_required');
  assert.equal(rk(b, ['inbox', '--json']).json().items.length, 2, 'nothing was resolved');
  assert.equal(rk(b, ['resolve', one, '--answer', 'A', '--as', 'user']).code, 0);
  const mcp = await mcpSession(b, [INIT(), call(2, 'rookery_resolve', { id: two, answer: 'B' }), call(3, 'rookery_resolve', { id: two, answer: 'B', as: 'user' })]);
  assert.match(mcp.replies[1].result.content[0].text, /^as_required:/);
  assert.equal(mcp.replies[2].result.isError, false);
  const read = rk(b, ['read', two, '--json']).json();
  assert.deepEqual([read.replies[0].by, read.replies[0].text, read.message.labels['rookery.choice'], read.message.labels['rookery.inbox']], ['user', 'B', 'B', 'done']);
});

test('wait returns at once for an existing answer, starts at the last cursor, times out with exit 1 and names bad durations', async () => {
  const b = newRook();
  const id = card(b);
  assert.equal(rk(b, ['resolve', id, '--answer', 'A', '--as', 'user']).code, 0);
  const t0 = Date.now();
  const got = rk(b, ['wait', id, '--timeout', '30s']);
  assert.equal(got.code, 0);
  assert.ok(Date.now() - t0 < 3000, 'it did not wait');
  const event = JSON.parse(got.out);
  assert.deepEqual([event.type, event.message.by, event.message.text, event.message.re], ['message.posted', 'user', 'A', id]);
  assert.match(got.err, new RegExp(`^next: .* wait ${id} .*--after ${event.cursor}\\n$`));

  const none = rk(b, ['wait', '--timeout', '1s', '--json']);
  assert.equal(none.code, 1);
  assert.match(none.err, /timeout/);
  assert.equal(rk(b, ['wait', '--timeout', '1s']).err.split('\n')[0].startsWith('rookery: timeout:'), true);
  assert.equal(rk(b, ['wait', '--timeout', 'soon', '--json']).errJson().reason, 'invalid_duration');

  const waiting = rkAsync(b, ['wait', '--channel', 'later/x', '--timeout', '20s']);
  await sleep(500);
  rk(b, ['post', 'later/x', 'arrives after the wait began']);
  const late = await waiting;
  assert.equal(JSON.parse(late.out).message.text, 'arrives after the wait began');

  for (const args of [['post', 'c/x', 'w'], ['tasks', 'create', 'ci', 't'], ['react', id, '+1'], ['label', id, 'k=v'], ['edit', id, 'new']]) {
    assert.ok(Number.isInteger(rk(b, [...args, '--json']).json().cursor), `${args[0]} carries a cursor`);
  }
});

test('help prints to stdout with exit 0 and a usage error exits 2 with the --json error shape', () => {
  const b = newRook();
  for (const args of [['--help'], ['post', '--help'], ['tasks', 'complete', '--help']]) {
    const r = rk(b, args);
    assert.deepEqual([r.code, r.err], [0, ''], args.join(' '));
    assert.match(r.out, /usage: rookery/);
  }
  const bad = rk(b, ['post', '--nope', 'x', '--json']);
  assert.equal(bad.code, 2);
  assert.deepEqual(Object.keys(bad.errJson()), ['reason', 'message', 'hint', 'next']);
  assert.equal(bad.errJson().reason, 'usage');
  assert.equal(rk(b, ['read']).code, 2);
});

test('link makes a symlink, replaces its own and refuses a plain file with link_exists', () => {
  const b = newRook();
  const dir = join(b.root, 'bin2');
  const first = rk(b, ['link', '--dir', dir, '--json']).json();
  assert.equal(readlinkSync(join(dir, 'rookery')), first.target);
  assert.ok(first.target.endsWith('/rookery.mjs'));
  const again = rk(b, ['link', '--dir', dir, '--json']).json();
  assert.equal(again.replaced, first.target);
  assert.ok(lstatSync(join(dir, 'rookery')).isSymbolicLink());
  const other = join(b.root, 'bin3');
  mkdirSync(other);
  writeFileSync(join(other, 'rookery'), 'plain');
  const blocked = rk(b, ['link', '--dir', other, '--json']);
  assert.equal(blocked.errJson().reason, 'link_exists');
});
