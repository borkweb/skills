// verbs.mjs — the CLI verb table. Each verb: its argument spec, whether it writes, and run(c) -> result; human(result, c)
// gives the plain output Board's CLI prints (without --json).
import { readFileSync, writeFileSync } from 'node:fs';
import { repoSlug } from './actor.mjs';
import { writeCard } from './cards.mjs';
import { queryEvents, threadStart, timeoutError, waitEvent } from './events.mjs';
import { stored } from './files.mjs';
import { briefOf, briefText, cliPrefix, inboxAll, resolveItem } from './inbox.mjs';
import { createMessage, deleteMessage, editMessage, labelMessage, listChannels, reactMessage, readChannel, readThread } from './messages.mjs';
import { lastCursor } from './model.mjs';
import { prepareProof } from './proof.mjs';
import { createSchema, listSchemas, needSchema } from './schemas.mjs';
import * as T from './tasks.mjs';
import { runTask } from './taskrun.mjs';
import { fail, usage } from './errors.mjs';
import { cut, jparse, parseDuration } from './util.mjs';
import { chmodSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MSG = /^msg_[0-9a-z]+$/;
const CLI = fileURLToPath(new URL('../rookery.mjs', import.meta.url));

const readText = (p) => {
  try { return readFileSync(p === '-' ? 0 : p, 'utf8'); } catch (e) { return usage(`cannot read ${p === '-' ? 'stdin' : p}: ${e.code ?? e.message}`); }
};

// Text from a positional argument or from a file flag (- is stdin), never both.
function textOf(o, positional, flag = 'file') {
  if (o[flag] !== undefined) {
    if (positional !== undefined) usage(`give the text or --${flag}, not both`);
    return readText(o[flag]);
  }
  return positional;
}

function kv(list = [], what = 'label') {
  const out = {};
  for (const s of list) {
    const i = s.indexOf('=');
    if (i < 1) usage(`${what} ${JSON.stringify(cut(s, 40))} is not key=value`);
    out[s.slice(0, i)] = s.slice(i + 1);
  }
  return out;
}

const int = (name, v) => { if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 0) usage(`--${name} must be a non-negative integer`); return n; };
const lease = (o) => (o.lease === undefined ? undefined : parseDuration(o.lease));
const creds = (o) => ({ epoch: int('epoch', o.epoch), token: o.token });
const slugOf = (c) => repoSlug(c.env, { path: c.o.repo });

function proofInput(o) {
  const files = [];
  for (const [n, v] of o._order) {
    if (n === 'proof-file') files.push({ path: v });
    else if (n === 'proof-file-kind') { if (!files.length) usage('--proof-file-kind needs a --proof-file before it'); files.at(-1).kind = v; }
  }
  const items = (o.proof ?? []).map((s) => { const j = jparse(s, undefined); return j === undefined ? usage('--proof is not valid JSON') : j; });
  return { runs: o.run ?? [], files, urls: o.url ?? [], items, runTimeoutMs: o['run-timeout'] === undefined ? undefined : parseDuration(o['run-timeout']), stream: true };
}
const PROOF_FLAGS = { multi: ['run', 'proof-file', 'proof-file-kind', 'url', 'proof'], vals: ['run-timeout'] };

const merge = (a, b) => ({ vals: [...(a.vals ?? []), ...(b.vals ?? [])], bools: [...(a.bools ?? []), ...(b.bools ?? [])], multi: [...(a.multi ?? []), ...(b.multi ?? [])] });

const line = (m) => `${m.id} ${m.by} ${m.createdAt}  ${cut((m.text || '').split('\n')[0], 100)}`;

// ---- card ---------------------------------------------------------------------------------------------------

function cardOpts(c) {
  const { o } = c;
  const block = o['block-file'] === undefined ? {} : jparse(readText(o['block-file']), null) ?? usage('--block-file is not valid JSON');
  const ask = block.ask ?? {};
  const options = ask.options ?? (o.options === undefined ? (o.option ?? []).map((s) => { const i = s.indexOf('='); return i < 0 ? { label: s, description: '' } : { label: s.slice(0, i), description: s.slice(i + 1) }; }) : jparse(o.options, null) ?? usage('--options is not valid JSON'));
  return {
    status: block.status ?? o.status,
    asked: block.asked ?? textOf(o, o.asked, 'asked-file'),
    did: block.did ?? textOf(o, o.did, 'did-file'),
    question: ask.question ?? o.question, options, recommendation: ask.recommendation ?? o.recommendation, kind: ask.kind ?? o.kind,
    next: block.next ?? textOf(o, o.next, 'next-file'),
    repoPath: block.repoPath ?? (o.repo ? resolve(o.repo) : undefined), branch: block.branch ?? o.branch, run: block.run ?? o['run-id'], task: block.task ?? o.task,
  };
}

// ---- the table ------------------------------------------------------------------------------------------------

export const VERBS = {
  whoami: { summary: 'Print the actor and how it was resolved.', args: '', pos: [0, 0], noStore: true, run: (c) => ({ actor: c.ctx.actor, step: c.ctx.step }), human: (r) => `${r.actor} (${r.step})` },

  channels: { summary: 'List channels with their message counts.', args: '', pos: [0, 0], run: (c) => listChannels(c.ctx), human: (r) => r.channels.map((x) => `${x.channel} ${x.count}`).join('\n') },

  read: {
    summary: 'Read a channel (threads, newest first) or a thread by message id.', args: '<channel|id> [--by a] [--label k=v] [--text s] [--limit n] [--before id]', pos: [1, 1],
    vals: ['by', 'text', 'limit', 'before'], multi: ['label'],
    run: (c) => (MSG.test(c.pos[0]) ? readThread(c.ctx, c.pos[0])
      : readChannel(c.ctx, c.pos[0], { by: c.o.by, labels: kv(c.o.label), text: c.o.text, limit: int('limit', c.o.limit) ?? 20, before: c.o.before })),
    human: (r) => (r.threads ? r.threads.map((t) => `${line(t.message)}${t.replyCount ? ` (${t.replyCount} replies)` : ''}`).join('\n') : [line(r.message), ...r.replies.map((m) => `  ${line(m)}`)].join('\n')),
  },

  post: {
    summary: 'Post a message to a channel.', args: '<channel> [text] [--file p|-] [--schema name@v <json>] [--label k=v] [--attach path] [--idempotency-key k]', pos: [1, 2], write: true,
    vals: ['file', 'schema', 'idempotency-key'], multi: ['label', 'attach'],
    run: (c) => message(c, { channel: c.pos[0] }, c.pos[1]),
    human: (r) => r.message.id,
  },
  reply: {
    summary: 'Reply in a thread.', args: '<id> [text] [--file p|-] [--schema name@v <json>] [--label k=v] [--attach path] [--idempotency-key k]', pos: [1, 2], write: true,
    vals: ['file', 'schema', 'idempotency-key'], multi: ['label', 'attach'],
    run: (c) => message(c, { replyTo: c.pos[0] }, c.pos[1]),
    human: (r) => r.message.id,
  },
  edit: { summary: 'Change the text of a message.', args: '<id> [text] [--file p|-] [--if-revision n]', pos: [1, 2], write: true, vals: ['file', 'if-revision'], run: (c) => editMessage(c.ctx, c.pos[0], textOf(c.o, c.pos[1]), { ifRevision: int('if-revision', c.o['if-revision']) }), human: (r) => `edited ${r.message.id}` },
  delete: { summary: 'Soft-delete a message (a task root is canceled).', args: '<id> [--if-revision n]', pos: [1, 1], write: true, vals: ['if-revision'], run: (c) => deleteMessage(c.ctx, c.pos[0], { ifRevision: int('if-revision', c.o['if-revision']) }), human: (r) => `deleted ${r.message.id}` },
  react: { summary: 'Add or remove a reaction.', args: '<id> <emoji> [--remove]', pos: [2, 2], write: true, bools: ['remove'], run: (c) => reactMessage(c.ctx, c.pos[0], c.pos[1], { remove: !!c.o.remove }), human: (r) => `reacted ${r.message.id}` },
  label: {
    summary: 'Set or remove labels.', args: '<id> [k=v ...] [--unset k] [--if k=v] [--if-unset k]', pos: [1, Infinity], write: true, multi: ['unset', 'if', 'if-unset'],
    run: (c) => labelMessage(c.ctx, c.pos[0], { set: kv(c.pos.slice(1)), unset: c.o.unset ?? [], ifEq: kv(c.o.if), ifUnset: c.o['if-unset'] ?? [] }),
    human: (r) => `labeled ${r.message.id}`,
  },

  card: {
    summary: 'Write a handoff card.', args: '[<channel>] --status s --asked t --did t [--question t --option label=description ...] [proof flags]', pos: [0, 1], write: true,
    ...merge({ vals: ['status', 'asked', 'asked-file', 'did', 'did-file', 'question', 'options', 'recommendation', 'kind', 'next', 'next-file', 'repo', 'branch', 'run-id', 'task', 'idempotency-key', 'block-file'], multi: ['option'] }, PROOF_FLAGS),
    run: async (c) => {
      const base = cardOpts(c);
      const proof = await prepareProof(c.ctx, { ...proofInput(c.o), home: c.ctx.store.home });
      const slug = slugOf(c);
      return writeCard(c.ctx, { ...base, channel: c.pos[0], repo: slug, proofItems: proof.items, attachments: proof.attachments, idem: c.o['idempotency-key'] });
    },
    human: (r) => r.message.id,
  },

  inbox: {
    summary: 'List what waits on the user.', args: '[--repo path]', pos: [0, 0], vals: ['repo'],
    run: async (c) => ({ items: await inboxAll(c.ctx, c.o.repo ? { repo: slugOf(c) } : {}, c.openGeneral), cursor: lastCursor(c.ctx.store) }),
    human: (r) => {
      if (!r.items.length) return 'nothing waiting on you';
      const L = [`${r.items.length} waiting on you`];
      r.items.forEach((i, n) => {
        L.push(`[${n + 1}] ${i.type} ${i.id} ${i.channel}  ${i.age}  by ${i.by}`, `    ${cut(i.question.split('\n')[0], 160)}`);
        if (i.options.length) L.push(`    options: ${i.options.map((x) => (x.label === i.recommendation ? `${x.label} (recommended)` : x.label)).join(' | ')}`);
        L.push(`    answer: ${i.answer}`);
      });
      return L.join('\n');
    },
  },
  resolve: {
    summary: 'Answer or dismiss an inbox item.', args: '<id> (--answer t | --answer-file p|- | --dismiss [--note t])', pos: [1, 1], write: true, vals: ['answer', 'answer-file', 'note'], bools: ['dismiss'],
    run: (c) => resolveItem(c.ctx, c.pos[0], { answer: textOf(c.o, c.o.answer, 'answer-file'), dismiss: !!c.o.dismiss, note: c.o.note }),
    human: (r) => `resolved ${r.item}`,
  },
  brief: {
    summary: 'What a new session reads first: actor, inbox, tasks, cards.', args: '[--repo path]', pos: [0, 0], vals: ['repo'],
    run: (c) => briefOf(c.ctx, { slug: slugOf(c), openGeneral: c.openGeneral }),
    human: (r) => briefText(r),
  },

  'tasks list': {
    summary: 'List tasks.', args: '[channel] [--state a,b] [--for p] [--repo path]', pos: [0, 1], vals: ['state', 'for', 'repo'],
    run: (c) => T.listTasks(c.ctx, { channel: c.pos[0], states: c.o.state?.split(','), forProfile: c.o.for, repo: c.o.repo ? slugOf(c) : undefined }),
    human: (r) => r.tasks.map(({ message: m, task }) => `${task.state} ${m.id} ${m.channel} ${cut(m.text.split('\n')[0], 80)}`).join('\n'),
  },
  'tasks create': {
    summary: 'Create a task from a channel and text, or from an existing root id.', args: '<channel> [text] | <id>', pos: [1, 2], write: true,
    vals: ['for', 'repo', 'idempotency-key', 'lease', 'file'], multi: ['needs', 'label'], bools: ['claim', 'require-verified'],
    run: (c) => {
      const isId = MSG.test(c.pos[0]);
      const slug = slugOf(c);
      return T.createTask(c.ctx, {
        ...(isId ? { id: c.pos[0] } : { channel: c.pos[0], text: textOf(c.o, c.pos[1]) }), needs: c.o.needs ?? [], for: c.o.for, labels: { ...kv(c.o.label), ...(slug ? { repo: slug } : {}) },
        claim: !!c.o.claim, lease: lease(c.o), requireVerified: !!c.o['require-verified'], idem: c.o['idempotency-key'],
      });
    },
    human: (r) => (r.epoch ? `${r.message.id}\nclaimed ${r.message.id} epoch ${r.epoch} until ${r.until}` : r.message.id),
  },
  'tasks claim': {
    summary: 'Claim a ready task by id, or the oldest ready task in a channel.', args: '<id> | --ready <channel> [--label k=v] [--from a] [--wait d] [--lease d]', pos: [0, 1], write: true,
    vals: ['ready', 'from', 'wait', 'lease'], multi: ['label'],
    run: async (c) => {
      if (c.pos[0] && c.o.ready) usage('give a task id or --ready, not both');
      if (!c.pos[0] && !c.o.ready) usage('tasks claim needs a task id or --ready <channel>');
      if (c.pos[0]) return T.claimTask(c.ctx, c.pos[0], { lease: lease(c.o) });
      const want = { channel: c.o.ready, labels: kv(c.o.label), from: c.o.from, lease: lease(c.o) };
      const deadline = c.o.wait === undefined ? undefined : Date.now() + parseDuration(c.o.wait);
      for (;;) {
        try { return T.claimReady(c.ctx, want); } catch (e) {
          if (e.code !== 'nothing_ready' || deadline === undefined) throw e;
          if (Date.now() >= deadline) return timeoutError(`no ready task in ${c.o.ready} within ${c.o.wait}`);
          const after = lastCursor(c.ctx.store);
          await waitEvent(c.ctx, { after, filter: { types: ['task.ready', 'task.created', 'task.released', 'task.expired'] }, timeoutMs: Math.min(1000, Math.max(1, deadline - Date.now())) });
        }
      }
    },
    human: (r) => `claimed ${r.message.id} epoch ${r.epoch} until ${r.until}`,
  },
  'tasks run': {
    summary: 'Claim a task, run a command (no shell), renew the lease, then complete or fail it.', args: '<id> | --ready <channel> [--lease d] -- <argv...>', pos: [0, 1], write: true,
    vals: ['ready', 'from', 'lease'], multi: ['label'],
    run: async (c) => {
      if (!c.rest?.length) usage('tasks run needs a command after --');
      if (c.pos[0] && c.o.ready) usage('give a task id or --ready, not both');
      if (!c.pos[0] && !c.o.ready) usage('tasks run needs a task id or --ready <channel>');
      return { exit: await runTask(c.ctx, { id: c.pos[0], ready: c.o.ready, lease: lease(c.o), labels: kv(c.o.label), from: c.o.from, argv: c.rest }) };
    },
    human: () => undefined,
    exitOf: (r) => r.exit,
  },
  'tasks renew': { summary: 'Renew the lease of a claimed task.', args: '<id> [--lease d] [--epoch n --token t]', pos: [1, 1], write: true, vals: ['lease', 'epoch', 'token'], run: (c) => T.renewTask(c.ctx, c.pos[0], { lease: lease(c.o), ...creds(c.o) }), human: (r) => `renewed ${r.message.id} until ${r.until}` },
  'tasks release': { summary: 'Release a claim.', args: '<id> [--epoch n --token t]', pos: [1, 1], write: true, vals: ['epoch', 'token'], run: (c) => T.releaseTask(c.ctx, c.pos[0], creds(c.o)), human: (r) => `released ${r.message.id}` },
  'tasks complete': {
    summary: 'Complete a claimed task; proof of kind command, file or url is required.', args: '<id> [result] [--result-file p|-] [proof flags] [--epoch n --token t]', pos: [1, 2], write: true,
    ...merge({ vals: ['result-file', 'epoch', 'token'] }, PROOF_FLAGS),
    run: async (c) => {
      const proof = await prepareProof(c.ctx, { ...proofInput(c.o), home: c.ctx.store.home });
      return T.completeTask(c.ctx, c.pos[0], { text: textOf(c.o, c.pos[1], 'result-file'), items: proof.items, attachments: proof.attachments, ...creds(c.o) });
    },
    human: (r) => `completed ${r.message.id}`,
  },
  'tasks fail': { summary: 'Fail a claimed task.', args: '<id> <reason> [--reason-file p|-] [--epoch n --token t]', pos: [1, 2], write: true, vals: ['reason-file', 'epoch', 'token'], run: (c) => T.failTask(c.ctx, c.pos[0], textOf(c.o, c.pos[1], 'reason-file'), { creds: creds(c.o) }), human: (r) => `failed ${r.message.id}` },
  'tasks block': { summary: 'Block a claimed task.', args: '<id> <reason> [--kind person|external] [--epoch n --token t]', pos: [1, 2], write: true, vals: ['reason-file', 'kind', 'epoch', 'token'], run: (c) => T.blockTask(c.ctx, c.pos[0], textOf(c.o, c.pos[1], 'reason-file'), { creds: creds(c.o), kind: c.o.kind }), human: (r) => `blocked ${r.message.id}` },
  'tasks unblock': { summary: 'Unblock a task.', args: '<id>', pos: [1, 1], write: true, run: (c) => T.unblockTask(c.ctx, c.pos[0]), human: (r) => `unblocked ${r.message.id}` },
  'tasks reopen': { summary: 'Reopen a failed task.', args: '<id>', pos: [1, 1], write: true, run: (c) => T.reopenTask(c.ctx, c.pos[0]), human: (r) => `reopened ${r.message.id}` },
  'tasks cancel': { summary: 'Cancel a task.', args: '<id> <reason> [--reason-file p|-]', pos: [1, 2], write: true, vals: ['reason-file'], run: (c) => T.cancelTask(c.ctx, c.pos[0], textOf(c.o, c.pos[1], 'reason-file')), human: (r) => `canceled ${r.message.id}` },
  'tasks assign': {
    summary: 'Assign a task to a profile, or clear the assignment.', args: '<id> <profile> | <id> --none', pos: [1, 2], write: true, bools: ['none'],
    run: (c) => { if (!!c.o.none === (c.pos[1] !== undefined)) usage('give a profile or --none'); return T.assignTask(c.ctx, c.pos[0], c.o.none ? null : c.pos[1]); },
    human: (r) => `assigned ${r.message.id}`,
  },
  'tasks needs': {
    summary: 'Set the tasks that a task waits on.', args: '<id> <ids...> | <id> --none', pos: [1, Infinity], write: true, bools: ['none'],
    run: (c) => { if (!!c.o.none === (c.pos.length > 1)) usage('give ids or --none'); return T.setNeeds(c.ctx, c.pos[0], c.o.none ? [] : c.pos.slice(1)); },
    human: (r) => `needs set on ${r.message.id}`,
  },

  events: {
    summary: 'List events after a cursor.', args: '[--after n] [--type a,b] [--channel c] [--re id] [--limit n]', pos: [0, 0], vals: ['after', 'type', 'channel', 're', 'limit'],
    run: (c) => queryEvents(c.ctx, { after: int('after', c.o.after) ?? 0, types: c.o.type?.split(','), channel: c.o.channel, re: c.o.re, limit: int('limit', c.o.limit) ?? 100 }),
    human: (r) => r.events.map((e) => JSON.stringify(e)).join('\n'),
  },
  schemas: null,
  'schemas create': {
    summary: 'Create a schema: name@version from a JSON file.', args: '<name@version> --file p|- [--description t]', pos: [1, 1], write: true, vals: ['file', 'description'],
    run: (c) => { if (c.o.file === undefined) usage('schemas create needs --file'); return createSchema(c.ctx, c.pos[0], jparse(readText(c.o.file), undefined) ?? usage('the schema file is not valid JSON'), c.o.description); },
    human: (r) => `${r.created ? 'created' : 'unchanged'} ${r.schema.name}@${r.schema.version}`,
  },
  'schemas inspect': { summary: 'Print a schema.', args: '<name@version>', pos: [1, 1], run: (c) => ({ schema: needSchema(c.ctx.store, c.pos[0]) }), human: (r) => JSON.stringify(r.schema, null, 2) },
  'schemas list': { summary: 'List schemas.', args: '', pos: [0, 0], run: (c) => ({ schemas: listSchemas(c.ctx.store) }), human: (r) => r.schemas.map((s) => `${s.name}@${s.version}`).join('\n') },

  wait: {
    summary: 'Wait for the next matching event; prints it as one JSON line. Run it as a background task; re-arm only on timeout.', args: '[id] [--channel c] [--type a,b] [--label k=v] [--re id] [--after n] [--timeout d]', pos: [0, 1],
    vals: ['channel', 'type', 're', 'after', 'timeout'], multi: ['label'],
    run: async (c) => {
      const { o, ctx } = c;
      const filter = { types: o.type?.split(','), channel: o.channel, re: o.re, labels: kv(o.label) };
      let after = int('after', o.after);
      if (c.pos[0]) { const s = threadStart(ctx, c.pos[0]); filter.re ??= s.re; after ??= s.after; }
      after ??= lastCursor(ctx.store);
      const timeout = o.timeout ?? '30m';
      const e = await waitEvent(ctx, { after, filter, timeoutMs: parseDuration(timeout) });
      if (!e) return timeoutError(`no matching event within ${timeout}`);
      const again = ['wait', c.pos[0], ...(o.channel ? ['--channel', o.channel] : []), ...(o.type ? ['--type', o.type] : []), ...(o.re && !c.pos[0] ? ['--re', o.re] : []), '--after', String(e.cursor)].filter((x) => x !== undefined);
      process.stderr.write(`next: ${cliPrefix(c.env)} ${again.join(' ')}\n`);
      return e;
    },
    human: (r) => JSON.stringify(r),
    jsonOf: (r) => r,
  },
  tail: {
    summary: 'Print each event as one JSON line, as events arrive.', args: '[channel] [--after n] [--re id]', pos: [0, 1], vals: ['after', 're'],
    run: async (c) => {
      let after = int('after', c.o.after) ?? lastCursor(c.ctx.store);
      for (;;) {
        const e = await waitEvent(c.ctx, { after, filter: { channel: c.pos[0], re: c.o.re } });
        after = e.cursor;
        process.stdout.write(`${JSON.stringify(e)}\n`);
      }
    },
    human: () => undefined,
  },
  watch: {
    summary: 'Run the watchers in watchers.json: react to events with fixed actions.', args: '[--once] [--check] [--from-start] [--config p]', pos: [0, 0], write: true, vals: ['config'], bools: ['once', 'check', 'from-start'],
    run: async (c) => (await import('./watch.mjs')).runWatch(c),
    human: () => undefined,
    exitOf: (r) => r.exit,
    checkOnly: true,
  },

  download: {
    summary: 'Write an attachment to a file or stdout; for a message id, list its attachments.', args: '<file id | message id> [--out path]', pos: [1, 1], vals: ['out'],
    run: (c) => {
      if (MSG.test(c.pos[0])) return { attachments: readThread(c.ctx, c.pos[0]).message.attachments };
      const path = stored(c.ctx.store.home, c.pos[0]);
      if (!path) usage('a file id looks like file_<64 hex>');
      let buf;
      try { buf = readFileSync(path); } catch { fail('message_not_found', `no stored file ${c.pos[0]}`); }
      if (c.o.out) { writeFileSync(c.o.out, buf, { mode: 0o600 }); return { id: c.pos[0], out: c.o.out, size: buf.length }; }
      process.stdout.write(buf);
      return { id: c.pos[0], size: buf.length, quiet: true };
    },
    human: (r) => (r.quiet ? undefined : r.attachments ? r.attachments.map((a) => `${a.id} ${a.name} ${a.size}`).join('\n') : `wrote ${r.out}`),
  },

  link: {
    summary: 'Symlink rookery into a directory on PATH (default ~/.local/bin). Run it again after a plugin update.', args: '[--dir d]', pos: [0, 0], vals: ['dir'], noStore: true, noBuilder: false,
    run: (c) => link(c),
    human: (r) => `linked ${r.link} -> ${r.target}${r.replaced ? ` (was ${r.replaced})` : ''}`,
  },
};
delete VERBS.schemas;

function link(c) {
  const dir = resolve(c.o.dir ?? join(c.env.HOME ?? '', '.local', 'bin'));
  const path = join(dir, 'rookery');
  mkdirSync(dir, { recursive: true });
  let replaced = null;
  let st = null;
  try { st = lstatSync(path); } catch { /* nothing there */ }
  if (st) {
    if (!st.isSymbolicLink() || basename(readlinkSync(path)) !== 'rookery.mjs') fail('link_exists', `${path} exists and is not a rookery link`, path);
    replaced = readlinkSync(path);
    rmSync(path);
  }
  symlinkSync(CLI, path);
  try { chmodSync(CLI, 0o755); } catch { /* a read-only plugin cache keeps its mode */ }
  return { link: path, target: CLI, replaced };
}

function message(c, where, positional) {
  const { o } = c;
  let text;
  let blocks;
  if (o.schema !== undefined) {
    const data = jparse(positional, undefined);
    if (data === undefined) usage('with --schema, give the block data as JSON after the channel or id');
    blocks = [{ schema: o.schema, data }];
    text = o.file === undefined ? '' : readText(o.file);
  } else text = textOf(o, positional);
  const attachments = (o.attach ?? []).map((p) => c.attach(p));
  return createMessage(c.ctx, { ...where, text, userBlocks: blocks, labels: kv(o.label), attachments, idem: o['idempotency-key'] });
}

export const WRITE_VERBS = new Set(['watch', ...Object.entries(VERBS).filter(([, v]) => v.write).map(([k]) => k)]);
