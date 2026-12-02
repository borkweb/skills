// test_tasks.mjs — the task state machine, claims, leases and the claim token (C3a-C3d, C5).
import assert from 'node:assert';
import { join } from 'node:path';
import test from 'node:test';
import * as T from './lib/tasks.mjs';
import { call, INIT, inproc, mcpSession, newRook, rk, rkAsync, toolJson } from './testkit.mjs';

const proof = [{ kind: 'command', summary: 'ran true', command: 'true', exitCode: 0, verified: true }];
const claimJson = (b, id, profile, extra = []) => rk(b, ['tasks', 'claim', id, '--json', ...extra], { ROOKERY_PROFILE: profile });

test('eight processes claim one ready task: exactly one wins and seven get task_claimed', async () => {
  const b = newRook();
  const id = rk(b, ['tasks', 'create', 'race', 'one task']).out.trim();
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => rkAsync(b, ['tasks', 'claim', id, '--json'], { ROOKERY_PROFILE: `p${i}` })));
  const won = runs.filter((r) => r.code === 0);
  assert.equal(won.length, 1);
  assert.equal(won[0].json().epoch, 1);
  assert.match(won[0].json().token, /^[0-9a-f]{32}$/);
  const lost = runs.filter((r) => r.code !== 0);
  assert.deepEqual(lost.map((r) => r.errJson().reason), Array(7).fill('task_claimed'));
});

test('a holder op with a wrong token fails with claim_lost and changes nothing', () => {
  const b = newRook();
  const id = rk(b, ['tasks', 'create', 'ci', 'guarded']).out.trim();
  const { epoch, token } = claimJson(b, id, 'p1').json();
  const view = () => [rk(b, ['read', id, '--json']).out, rk(b, ['events', '--json']).out];
  const before = view();
  const wrong = 'f'.repeat(32);
  const ops = [['renew'], ['release'], ['complete', '--run', 'true'], ['fail', 'because'], ['block', 'because']];
  for (const [op, ...rest] of ops) {
    const r = rk(b, ['tasks', op, id, ...rest, '--epoch', String(epoch), '--token', wrong, '--json'], { ROOKERY_PROFILE: 'p2' });
    assert.equal(r.code, 1, op);
    assert.equal(r.errJson().reason, 'claim_lost', op);
  }
  assert.deepEqual(view(), before);
  // the right pair, passed explicitly by a different profile, still works: the check never looks at the actor
  assert.equal(rk(b, ['tasks', 'renew', id, '--epoch', String(epoch), '--token', token], { ROOKERY_PROFILE: 'p2' }).code, 0);
});

test('a lapsed claim reads as ready without a write, and the next write sweeps it', async () => {
  const b = newRook();
  const t0 = '2030-01-01T00:00:00.000Z';
  const id = rk(b, ['tasks', 'create', 'ci', 'lapses'], { ROOKERY_NOW: t0 }).out.trim();
  assert.equal(rk(b, ['tasks', 'claim', id, '--lease', '30m'], { ROOKERY_NOW: t0 }).code, 0);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
  const stats = () => ({ events: db.prepare('SELECT COUNT(*) AS n FROM events').get().n, version: db.prepare('PRAGMA data_version').get().data_version });
  const before = stats();
  const later = { ROOKERY_NOW: '2030-01-01T01:00:00.000Z' };
  const read = rk(b, ['read', id, '--json'], later).json();
  assert.equal(read.message.labels['board.task'], 'ready');
  assert.equal(read.task.state, 'ready');
  assert.equal(read.task.claim, null);
  assert.equal(rk(b, ['tasks', 'list', '--json'], later).json().tasks[0].task.state, 'ready');
  assert.deepEqual(stats(), before, 'reads wrote nothing');
  assert.equal(rk(b, ['post', 'other', 'any write'], later).code, 0);
  const types = rk(b, ['events', '--json']).json().events.map((e) => e.type);
  assert.deepEqual(types.filter((t) => t.startsWith('task.')), ['task.created', 'task.ready', 'task.claimed', 'task.expired', 'task.ready']);
  db.close();
});

test('the claim token appears only in the claim result and in local_claims', async () => {
  const b = newRook();
  const id = rk(b, ['tasks', 'create', 'ci', 'secret holder', '--label', 'repo=demo']).out.trim();
  const claim = claimJson(b, id, 'p1').json();
  const token = claim.token;
  const outputs = {
    'events --json': rk(b, ['events', '--json']).out,
    'read thread': rk(b, ['read', id, '--json']).out,
    'read channel': rk(b, ['read', 'ci', '--json']).out,
    'tasks list': rk(b, ['tasks', 'list', '--json']).out,
    'brief': rk(b, ['brief', '--json']).out,
    'inbox': rk(b, ['inbox', '--json']).out,
    'wait': rk(b, ['wait', '--after', '0', '--timeout', '5s']).out,
  };
  const mcp = await mcpSession(b, [INIT(), call(2, 'rookery_tasks', { op: 'list' }), call(3, 'rookery_read', { id }), call(4, 'rookery_events', { after: 0 }), call(5, 'rookery_brief', {}), call(6, 'rookery_inbox', {})], { ROOKERY_PROFILE: 'p1' });
  outputs.mcp = mcp.lines.join('\n');
  for (const [name, out] of Object.entries(outputs)) { assert.ok(out.length > 20, name); assert.ok(!out.includes(token), `${name} leaks the token`); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(b.rk, 'general.db'), { readOnly: true });
  assert.equal(db.prepare('SELECT token FROM local_claims WHERE task_id = ?').get(id).token, token);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM tasks').all()).includes(token), 'the tasks table keeps only a hash');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM events').all()).includes(token));
  assert.equal(toolJson(mcp.replies.find((r) => r?.id === 2)).tasks[0].task.claim.by, 'p1');
  db.close();
});

// One row per operation x from-state of the operations table. '->x' is the resulting state, anything else an error code.
const GRID = {
  claim: ['task_waiting', '->claimed', 'task_claimed', 'task_blocked', 'task_finished', 'task_finished', 'task_finished'],
  renew: ['claim_lost', 'claim_lost', '->claimed', 'claim_lost', 'task_finished', 'task_finished', 'task_finished'],
  release: ['claim_lost', 'claim_lost', '->ready', 'claim_lost', 'task_finished', 'task_finished', 'task_finished'],
  complete: ['claim_lost', 'claim_lost', '->completed', 'claim_lost', 'task_finished', 'task_finished', 'task_finished'],
  fail: ['claim_lost', 'claim_lost', '->failed', 'claim_lost', 'task_finished', 'task_finished', 'task_finished'],
  block: ['claim_lost', 'claim_lost', '->blocked', 'claim_lost', 'task_finished', 'task_finished', 'task_finished'],
  unblock: ['task_state', 'task_state', 'task_state', '->ready', 'task_finished', 'task_finished', 'task_finished'],
  reopen: ['task_state', 'task_state', 'task_state', 'task_state', 'task_finished', '->ready', 'task_finished'],
  cancel: ['->canceled', '->canceled', '->canceled', '->canceled', 'task_finished', '->canceled', 'task_finished'],
  assign: ['->waiting', '->ready', '->claimed', '->blocked', 'task_finished', 'task_finished', 'task_finished'],
  needs: ['->ready', '->ready', 'task_state', 'task_state', 'task_finished', 'task_finished', 'task_finished'],
};
const STATES = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'];

test('every task operation from every state follows the operations table, with its error precedence', async () => {
  const b = newRook();
  const h = await inproc(b, { as: 'owner' });
  const as = (actor) => ({ ...h.ctx, actor, cursor: 0 });
  const [owner, holder, other, mallory, user] = ['owner', 'holder', 'other', 'mallory', 'user'].map(as);
  let n = 0;
  const mk = (state) => {
    const mkTask = (needs = []) => T.createTask(owner, { channel: 'grid', text: `t${n++}`, needs });
    let need = null;
    let t;
    if (state === 'waiting') { need = mkTask().message.id; t = mkTask([need]); } else t = mkTask();
    const id = t.message.id;
    let creds = { epoch: 1, token: '0'.repeat(32) };
    if (['claimed', 'blocked', 'completed', 'failed'].includes(state)) {
      const c = T.claimTask(holder, id);
      creds = { epoch: c.epoch, token: c.token };
      if (state === 'blocked') T.blockTask(holder, id, 'why', { creds });
      if (state === 'completed') T.completeTask(holder, id, { items: proof, ...creds });
      if (state === 'failed') T.failTask(holder, id, 'why', { creds });
    }
    if (state === 'canceled') T.cancelTask(owner, id, 'why');
    return { id, creds, need };
  };
  const OPS = {
    claim: (id) => T.claimTask(other, id),
    renew: (id, cr) => T.renewTask(holder, id, cr), release: (id, cr) => T.releaseTask(holder, id, cr),
    complete: (id, cr) => T.completeTask(holder, id, { items: proof, ...cr }), fail: (id, cr) => T.failTask(holder, id, 'why', { creds: cr }),
    block: (id, cr) => T.blockTask(holder, id, 'why', { creds: cr }),
    unblock: (id) => T.unblockTask(owner, id), reopen: (id) => T.reopenTask(owner, id), cancel: (id) => T.cancelTask(owner, id, 'why'),
    assign: (id) => T.assignTask(owner, id, 'someone'), needs: (id) => T.setNeeds(owner, id, []),
  };
  const outcome = (fn) => { try { return `->${fn().task.state}`; } catch (e) { return e.code; } };
  const got = {};
  for (const op of Object.keys(GRID)) {
    for (const state of STATES) { const f = mk(state); got[`${op} from ${state}`] = outcome(() => OPS[op](f.id, f.creds)); }
  }
  const want = {};
  for (const [op, row] of Object.entries(GRID)) STATES.forEach((state, i) => { want[`${op} from ${state}`] = row[i]; });
  assert.deepEqual(got, want);

  const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code; } };
  // precedence: argument errors, message_not_found, task_finished, waiting/blocked/claimed, assigned, claim_lost, not_owned
  const plain = T.createTask(owner, { channel: 'grid', text: 'a plain task' });
  const note = (await import('./lib/messages.mjs')).createMessage(owner, { channel: 'grid', text: 'not a task' });
  for (const op of Object.keys(OPS)) assert.equal(code(() => OPS[op]('msg_missing', { epoch: 1, token: 'x' })), 'message_not_found', op);
  assert.equal(code(() => T.claimTask(other, note.message.id)), 'message_not_found', 'a message that is not a task');

  const waitFor = mk('waiting');
  T.assignTask(owner, waitFor.id, 'someone');
  assert.equal(code(() => T.claimTask(other, waitFor.id)), 'task_waiting', 'waiting beats assigned');
  const assigned = T.createTask(owner, { channel: 'grid', text: 'for someone', for: 'someone' });
  assert.equal(code(() => T.claimTask(other, assigned.message.id)), 'task_assigned');
  assert.equal(code(() => T.claimTask(as('someone'), assigned.message.id)), 'ok');

  const done = mk('completed');
  assert.equal(code(() => T.cancelTask(mallory, done.id, 'x')), 'task_finished', 'finished beats not_owned');
  const blocked = mk('blocked');
  assert.equal(code(() => T.cancelTask(mallory, blocked.id, 'x')), 'task_not_owned');
  assert.equal(code(() => T.cancelTask(user, blocked.id, 'x')), 'ok', 'user may cancel any task');

  const held = mk('claimed');
  assert.equal(code(() => T.completeTask(other, held.id, { items: [], epoch: held.creds.epoch, token: '1'.repeat(32) })), 'claim_lost', 'the claim is checked before the proof');
  assert.equal(code(() => T.renewTask(other, held.id)), 'claim_not_held');
  assert.equal(code(() => T.renewTask(other, held.id, held.creds)), 'ok', 'the pair is checked, never the actor');
  T.cancelTask(owner, held.id, 'stop');
  assert.equal(code(() => T.renewTask(holder, held.id, held.creds)), 'task_finished', 'a holder op after cancel');

  // needs: self, a non-task, a cycle
  const a = mk('ready').id;
  const c = mk('ready').id;
  assert.equal(code(() => T.setNeeds(owner, a, [a])), 'invalid_needs', 'self');
  assert.equal(code(() => T.setNeeds(owner, a, [note.message.id])), 'invalid_needs', 'a non-task');
  assert.equal(code(() => T.setNeeds(owner, a, ['msg_missing'])), 'invalid_needs', 'an unknown id');
  assert.equal(code(() => T.setNeeds(owner, a, [c])), 'ok');
  assert.equal(code(() => T.setNeeds(owner, c, [a])), 'invalid_needs', 'a cycle');
  assert.equal(code(() => T.createTask(owner, { channel: 'grid', text: 'x', needs: [note.message.id] })), 'invalid_needs', 'create with a non-task need');

  // R10: a waiter on a failed or canceled need stays waiting; completing a need readies its waiter
  for (const how of ['fail', 'cancel']) {
    const need = T.createTask(owner, { channel: 'grid', text: 'need' }).message.id;
    const waiter = T.createTask(owner, { channel: 'grid', text: 'waiter', needs: [need] }).message.id;
    const c1 = T.claimTask(holder, need);
    if (how === 'fail') T.failTask(holder, need, 'x', { creds: c1 }); else T.cancelTask(owner, need, 'x');
    assert.equal(T.listTasks(owner, { states: ['waiting'] }).tasks.find((t) => t.message.id === waiter).task.state, 'waiting', how);
    if (how === 'fail') {
      T.reopenTask(owner, need);
      const c2 = T.claimTask(holder, need);
      T.completeTask(holder, need, { items: proof, ...c2 });
      assert.equal(T.listTasks(owner, {}).tasks.find((t) => t.message.id === waiter).task.state, 'ready');
    }
  }
  assert.equal(plain.task.state, 'ready');
  h.close();
});
