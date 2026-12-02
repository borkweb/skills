// test_messages.mjs — Board's message shape, idempotency, ownership and the input rules (C4a-C4c, C18).
import assert from 'node:assert';
import { truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { cardData } from './lib/cards.mjs';
import { createMessage } from './lib/messages.mjs';
import { prepareProof } from './lib/proof.mjs';
import { createSchema } from './lib/schemas.mjs';
import { call, INIT, inproc, mcpSession, newRook, rk, rkAsync, toolJson } from './testkit.mjs';

const BOARD_KEYS = ['attachments', 'blocks', 'by', 'channel', 'createdAt', 'from', 'id', 'labels', 'noSync', 're', 'reactions', 'replyTo', 'revision', 'text'];

test('every message object has exactly Board\'s 14 keys, through the CLI and through MCP', async () => {
  const b = newRook();
  const root = rk(b, ['post', 'c/x', 'root', '--json']).json().message;
  const cliMessages = {
    post: root,
    reply: rk(b, ['reply', root.id, 'a reply', '--json']).json().message,
    card: rk(b, ['card', 'cards/demo', '--status', 'in-progress', '--asked', 'a', '--did', 'd', '--json']).json().message,
    task: rk(b, ['tasks', 'create', 'ci', 'a task', '--json']).json().message,
  };
  const mcp = await mcpSession(b, [
    INIT(),
    call(2, 'rookery_post', { channel: 'c/x', text: 'via mcp' }),
    call(3, 'rookery_post', { re: root.id, text: 'reply via mcp' }),
    call(4, 'rookery_card', { channel: 'cards/demo', status: 'in-progress', asked: 'a', did: 'd' }),
    call(5, 'rookery_tasks', { op: 'create', channel: 'ci', text: 'task via mcp' }),
  ]);
  const mcpMessages = Object.fromEntries(['post', 'reply', 'card', 'task'].map((k, i) => [k, toolJson(mcp.replies[i + 1]).message]));
  for (const [where, set] of [['cli', cliMessages], ['mcp', mcpMessages]]) {
    for (const [kind, m] of Object.entries(set)) assert.deepEqual(Object.keys(m).sort(), BOARD_KEYS, `${where} ${kind}`);
  }
  assert.deepEqual([cliMessages.reply.re, cliMessages.reply.replyTo], [root.id, null]);
});

test('eight processes that post with one idempotency key make one message; a repeat returns the original', async () => {
  const b = newRook();
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => rkAsync(b, ['post', 'idem/x', `payload ${i}`, '--idempotency-key', 'job:1', '--json'])));
  assert.deepEqual(runs.map((r) => r.code), Array(8).fill(0));
  const results = runs.map((r) => r.json());
  assert.equal(new Set(results.map((r) => r.message.id)).size, 1);
  assert.equal(results.filter((r) => r.replayed).length, 7);
  const before = rk(b, ['events', '--json']).json().events.length;
  const again = rk(b, ['post', 'other/channel', 'a different payload', '--idempotency-key', 'job:1', '--json']).json();
  assert.equal(again.replayed, true);
  assert.equal(again.message.id, results[0].message.id);
  assert.equal(again.message.channel, 'idem/x');
  assert.equal(rk(b, ['events', '--json']).json().events.length, before, 'a replay emits no event');
  assert.equal(rk(b, ['read', 'idem/x', '--json']).json().threads.length, 1);
});

test('only the author or user can edit or delete; a stale revision conflicts; deleting a task root cancels it unless completed', () => {
  const b = newRook();
  const id = rk(b, ['post', 'c/x', 'mine'], { ROOKERY_PROFILE: 'alice' }).out.trim();
  const reason = (args, p) => rk(b, [...args, '--json'], { ROOKERY_PROFILE: p }).errJson().reason;
  assert.equal(reason(['edit', id, 'hijack'], 'bob'), 'message_not_owned');
  assert.equal(reason(['delete', id], 'bob'), 'message_not_owned');
  assert.equal(reason(['edit', id, 'stale', '--if-revision', '7'], 'alice'), 'revision_conflict');
  assert.equal(rk(b, ['edit', id, 'by the user'], { ROOKERY_PROFILE: 'user' }).code, 0);
  const m = rk(b, ['read', id, '--json']).json().message;
  assert.deepEqual([m.text, m.revision], ['by the user', 2]);
  assert.equal(rk(b, ['label', id, 'k=v'], { ROOKERY_PROFILE: 'bob' }).code, 0, 'a label change does not need ownership');
  assert.equal(rk(b, ['read', id, '--json']).json().message.revision, 2, 'and does not bump the revision');
  assert.equal(reason(['label', id, 'x=y', '--if', 'k=other'], 'bob'), 'label_conflict');
  assert.equal(reason(['label', id, 'rookery.inbox=done'], 'bob'), 'reserved_label');
  assert.equal(reason(['edit', id, 'x', '--if-revision', '2'], 'bob'), 'message_not_owned');

  const open = rk(b, ['tasks', 'create', 'ci', 'open task'], { ROOKERY_PROFILE: 'alice' }).out.trim();
  assert.equal(rk(b, ['delete', open], { ROOKERY_PROFILE: 'alice' }).code, 0);
  assert.equal(rk(b, ['read', open, '--json']).json().task.state, 'canceled');
  const done = rk(b, ['tasks', 'create', 'ci', 'done task', '--claim'], { ROOKERY_PROFILE: 'alice' }).out.split('\n')[0];
  assert.equal(rk(b, ['tasks', 'complete', done, '--run', 'true'], { ROOKERY_PROFILE: 'alice' }).code, 0);
  assert.equal(rk(b, ['delete', done], { ROOKERY_PROFILE: 'alice' }).code, 0);
  assert.equal(rk(b, ['read', done, '--json']).json().task.state, 'completed');
  assert.equal(rk(b, ['delete', id], { ROOKERY_PROFILE: 'alice' }).code, 0);
  assert.equal(reason(['react', id, '+1'], 'bob'), 'message_deleted');
});

test('every input rule rejects its nearest bad value with its code', async () => {
  const b = newRook();
  const h = await inproc(b);
  const { ctx } = h;
  const post = (o) => () => createMessage(ctx, { channel: 'c/x', text: 'ok', ...o });
  const seg = (n) => 'a'.repeat(n);
  const big = join(b.root, 'big.bin');
  writeFileSync(big, '');
  truncateSync(big, 25 * 1024 * 1024 + 1);
  const files = Array.from({ length: 11 }, (_, i) => { const f = join(b.root, `f${i}.txt`); writeFileSync(f, `f${i}`); return f; });
  const rows = [
    ['channel uppercase', post({ channel: 'Chat' }), 'invalid_channel'],
    ['channel with 9 segments', post({ channel: 'a/b/c/d/e/f/g/h/i' }), 'invalid_channel'],
    ['channel segment of 65 characters', post({ channel: `c/${seg(65)}` }), 'invalid_channel'],
    ['label key with a control character', post({ labels: { 'a\nb': 'v' } }), 'invalid_label'],
    ['label key under board.', post({ labels: { 'board.task': 'x' } }), 'reserved_label'],
    ['label key under rookery.', post({ labels: { 'rookery.inbox': 'open' } }), 'reserved_label'],
    ['label value with a control character', post({ labels: { k: 'a\u0007b' } }), 'invalid_label'],
    ['label value of 257 bytes', post({ labels: { k: seg(257) } }), 'invalid_label'],
    ['idempotency key of 129 characters', post({ idem: seg(129) }), 'usage'],
    ['text of 10,001 characters', post({ text: seg(10_001) }), 'text_too_long'],
    ['a schema with an unsupported keyword', () => createSchema(ctx, 'bad@1', { oneOf: [] }), 'invalid_schema'],
    ['block data that breaks its schema', () => { createSchema(ctx, 'rec@1', { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } }); return createMessage(ctx, { channel: 'c/x', userBlocks: [{ schema: 'rec@1', data: { n: 'x' } }] }); }, 'invalid_block'],
    ['a recommendation that is not an option label', () => cardData({ status: 'needs-decision', asked: 'a', did: 'd', question: 'q?', options: [{ label: 'A' }], recommendation: 'B' }), 'invalid_card'],
    ['a blocked card without a question', () => cardData({ status: 'blocked', asked: 'a', did: 'd' }), 'invalid_card'],
    ['a needs-decision card without a question', () => cardData({ status: 'needs-decision', asked: 'a', did: 'd' }), 'invalid_card'],
    ['a proof file of 25 MB + 1 byte', () => prepareProof(ctx, { files: [{ path: big }], home: b.rk }), 'proof_too_large'],
  ];
  for (const [name, fn, code] of rows) {
    let got = 'no error';
    try { await fn(); } catch (e) { got = e.code; }
    assert.equal(got, code, name);
  }
  const cli = (args) => rk(b, [...args, '--json']).errJson().reason;
  assert.equal(cli(['post', 'c/x', 'hi', ...files.flatMap((f) => ['--attach', f])]), 'usage', '11 attachments');
  assert.equal(cli(['whoami', '--as', 'Bad Profile']), 'invalid_profile');
  assert.equal(cli(['read', 'c/x', '--name', 'Bad Board']), 'usage');
  assert.equal(rk(b, ['post', 'c/x', 'ok', ...files.slice(0, 10).flatMap((f) => ['--attach', f])]).code, 0, 'ten attachments pass');
  h.close();
});
