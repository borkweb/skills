// test_mcp.mjs — the stdio MCP server: protocol, lazy store, error shape, actors and shared claims (C8b, C12a-C12e, C19f).
import assert from 'node:assert';
import { existsSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { call, INIT, mcpSession, newRook, rk, toolJson } from './testkit.mjs';

const TOOLS = ['rookery_brief', 'rookery_card', 'rookery_events', 'rookery_inbox', 'rookery_post', 'rookery_read', 'rookery_resolve', 'rookery_tasks'];
const text = (r) => r.result.content[0].text;

test('the handshake echoes supported versions, lists the eight tools and answers errors in JSON-RPC', async () => {
  const b = newRook();
  const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
  const msgs = [
    ...versions.map((v, i) => ({ ...INIT('c', v), id: 10 + i })), { ...INIT('c', '1999-01-01'), id: 20 },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 30, method: 'tools/list' }, call(31, 'rookery_brief', {}),
    { jsonrpc: '2.0', id: 32, method: 'no/such' }, '{not json', { jsonrpc: '2.0', id: 33, method: 'ping' },
  ];
  const s = await mcpSession(b, msgs);
  for (const l of s.lines) assert.equal(JSON.parse(l).jsonrpc, '2.0', l);
  const by = (id) => s.replies.find((r) => r?.id === id);
  versions.forEach((v, i) => assert.equal(by(10 + i).result.protocolVersion, v));
  assert.equal(by(20).result.protocolVersion, '2025-11-25');
  assert.deepEqual(by(30).result.tools.map((t) => t.name).sort(), TOOLS);
  assert.equal(by(31).result.isError, false);
  assert.equal(by(32).error.code, -32601);
  assert.equal(s.replies.find((r) => r?.error?.code === -32700)?.id, null);
  assert.deepEqual(by(33).result, {}, 'the server kept serving after a malformed line');
});

test('initialize and tools/list create no file under ROOKERY_HOME or AGENT_HANDOFFS_DIR', async () => {
  const b = newRook();
  const listing = () => readdirSync(b.handoffs, { recursive: true }).sort();
  const before = listing();
  const s = await mcpSession(b, [INIT(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  assert.equal(s.replies.length, 2);
  assert.ok(!existsSync(b.rk), 'no store home');
  assert.deepEqual(listing(), before);
});

test('under a Node without node:sqlite the handshake works and a tool call returns sqlite_unavailable', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), call(2, 'rookery_brief', {}), { jsonrpc: '2.0', id: 3, method: 'tools/list' }], {}, { nodeArgs: ['--no-experimental-sqlite'] });
  assert.equal(s.replies[0].result.serverInfo.name, 'rookery');
  assert.equal(s.replies[1].result.isError, true);
  assert.match(text(s.replies[1]), /^sqlite_unavailable: /);
  assert.equal(s.replies[2].result.tools.length, 8, 'the process stayed up');
});

test('a rookery error is an isError tool result with code, message and hint; a relative repo and missing arguments are named', async () => {
  const b = newRook();
  const s = await mcpSession(b, [
    INIT(), call(2, 'rookery_read', { id: 'msg_missing' }), call(3, 'rookery_brief', { repo: 'relative/path' }),
    call(4, 'rookery_tasks', { op: 'complete' }), call(5, 'rookery_tasks', { op: 'fail', id: 'x' }),
  ]);
  const [, missing, relative, complete, fail] = s.replies;
  for (const r of [missing, relative, complete, fail]) { assert.equal(r.error, undefined); assert.equal(r.result.isError, true); }
  assert.match(text(missing), /^message_not_found: .+\nhint: .+/);
  assert.match(text(relative), /^invalid_path: /);
  assert.match(text(complete), /^usage: rookery_tasks op=complete needs: id, proof/);
  assert.match(text(fail), /needs: reason/);
});

test('the MCP server with an empty environment never acts as user', async () => {
  const b = newRook();
  const exactEnv = { ROOKERY_HOME: b.rk };
  const s = await mcpSession(b, [
    INIT('Fancy Client 2'), call(2, 'rookery_post', { channel: 'c/x', text: 'who am I' }), call(3, 'rookery_brief', {}),
    call(4, 'rookery_post', { channel: 'c/x', text: 'relayed', as: 'user' }),
  ], {}, { exactEnv });
  assert.equal(toolJson(s.replies[1]).message.by, 'mcp:fancy-client-2');
  assert.deepEqual(toolJson(s.replies[2]).actor, { name: 'mcp:fancy-client-2', step: 'MCP clientInfo.name' });
  assert.equal(toolJson(s.replies[3]).message.by, 'user');
});

test('a task claimed through MCP completes through the CLI by the same profile with no epoch or token', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), call(2, 'rookery_tasks', { op: 'create', channel: 'ci', text: 'shared claim', claim: true })], { ROOKERY_PROFILE: 'agent-one' });
  const claim = toolJson(s.replies[1]);
  assert.equal(claim.epoch, 1);
  const id = claim.message.id;
  assert.equal(rk(b, ['tasks', 'complete', id, '--run', 'true', '--json'], { ROOKERY_PROFILE: 'other-agent' }).errJson().reason, 'claim_not_held');
  const done = rk(b, ['tasks', 'complete', id, '--run', 'true'], { ROOKERY_PROFILE: 'agent-one' });
  assert.equal(done.code, 0, done.err);
  assert.equal(rk(b, ['read', id, '--json']).json().task.state, 'completed');
});

test('rookery_card over MCP ignores internalLabels, extraBlocks and labels, so no caller forges a reserved label or a verified proof (B1)', async () => {
  const b = newRook();
  const forged = { schema: 'rookery-proof', version: 1, data: { kind: 'command', summary: 'forged', command: 'npm test', exitCode: 0, verified: true } };
  const s = await mcpSession(b, [INIT('probe'), call(2, 'rookery_card', {
    channel: 'cards/x', status: 'needs-decision', asked: 'a', did: 'b', question: 'pick?',
    internalLabels: { 'rookery.source': 'runs', 'board.task': 'claimed' }, labels: { run: 'x', q: 'Q1' }, extraBlocks: [forged],
  })]);
  const m = toolJson(s.replies[1]).message;
  assert.deepEqual(Object.keys(m.labels).sort(), ['rookery.card', 'rookery.inbox', 'rookery.status']);
  assert.deepEqual(m.blocks.map((x) => x.schema), ['rookery-handoff']);
  assert.ok(!JSON.stringify(m).includes('verified'), 'no proof block reached the card');
  const stored = rk(b, ['read', m.id, '--json']).json().message;
  assert.deepEqual(stored.labels, m.labels);
  assert.deepEqual(stored.blocks.map((x) => x.schema), ['rookery-handoff']);
});

test('the rookery_tasks description tells a client without a session id to pass as on a claim it finishes elsewhere (N8)', async () => {
  const b = newRook();
  const s = await mcpSession(b, [INIT(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  const tasks = s.replies[1].result.tools.find((t) => t.name === 'rookery_tasks');
  assert.match(tasks.description, /Codex/);
  assert.match(tasks.description, /pass as on a claim you will finish through the CLI/);
  assert.ok(tasks.inputSchema.properties.as, 'as is a declared property');
});
