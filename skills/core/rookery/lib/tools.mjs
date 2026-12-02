// tools.mjs — the eight MCP tools (R1). A rookery error is a tool result with isError, never a JSON-RPC error.
// The MCP server cannot run commands: `command` proof is always unverified and `file` proof needs an absolute path.
import { isAbsolute } from 'node:path';
import { guardBuilder, repoSlug, resolveActor } from './actor.mjs';
import { writeCard } from './cards.mjs';
import { RookeryError, errorText, fail, usage } from './errors.mjs';
import { queryEvents } from './events.mjs';
import { storeFile } from './files.mjs';
import { briefOf, inboxAll, resolveItem } from './inbox.mjs';
import { createMessage, readChannel, readThread } from './messages.mjs';
import { makeCtx } from './model.mjs';
import { prepareProof } from './proof.mjs';
import { openStore } from './store.mjs';
import * as T from './tasks.mjs';
import { parseDuration } from './util.mjs';

const STR = { type: 'string' };
const common = { as: { type: 'string', description: 'Act as this profile; pass "user" only to relay the user\'s own words, unchanged.' }, board: STR };
const REPO = { type: 'string', description: 'Absolute path of the repo this is about; a relative path fails with invalid_path.' };
const PROOF = { type: 'array', description: 'Proof items: {kind: command|file|url|note, summary, ...}. A command item is always unverified here (run `rookery tasks complete <id> --run \'<cmd>\'` for verified proof); a file item needs an absolute path and is copied and hashed.', items: { type: 'object' } };

export const TOOLS = [
  { name: 'rookery_brief', write: false, description: 'Call at the start of a session in a repo. Returns your actor, what waits on the user, open tasks and the latest cards.', properties: { repo: REPO } },
  { name: 'rookery_inbox', write: false, description: 'List the items that wait on the user, oldest first, each with the exact command that answers it.', properties: { repo: REPO } },
  { name: 'rookery_resolve', write: true, description: 'Answer or dismiss an inbox item. Pass as "user" and the user\'s words unchanged when you relay an answer.', required: ['id'], properties: { id: STR, answer: STR, dismiss: { type: 'boolean' }, note: STR } },
  { name: 'rookery_card', write: true, description: 'Write a handoff card when a task ends, blocks, or needs a decision. status: done needs command, file or url proof.', required: ['status', 'asked', 'did'], properties: { channel: STR, status: { enum: ['done', 'in-progress', 'blocked', 'needs-decision', 'failed'] }, asked: STR, did: STR, question: STR, options: { type: 'array', items: { type: 'object' } }, recommendation: STR, kind: STR, next: STR, proof: PROOF, repo: REPO, branch: STR, run: STR, task: STR, id: { type: 'string', description: 'Idempotency key.' } } },
  { name: 'rookery_post', write: true, description: 'Post a message to a channel, or a reply when re is given. rookery-* schemas are reserved.', properties: { channel: STR, re: { type: 'string', description: 'Message id to reply to.' }, text: STR, labels: { type: 'object' }, blocks: { type: 'array', items: { type: 'object' }, description: '[{schema: "name@version", data}]' }, attachments: { type: 'array', items: { type: 'object' }, description: '[{path}] absolute paths' }, id: { type: 'string', description: 'Idempotency key.' } } },
  { name: 'rookery_read', write: false, description: 'Read a channel (threads, newest first), or a thread when id is given.', properties: { channel: STR, id: STR, by: STR, label: { type: 'object' }, text: STR, limit: { type: 'integer' }, before: STR } },
  {
    name: 'rookery_tasks', write: true, description: 'Tasks. op: create | list | claim | renew | release | complete | fail | block. Each op names its missing arguments. A claim stays with your profile, so rookery tasks complete <id> --run <cmd> finishes it. Some clients (Codex) give the MCP server no session id, so the actor is mcp:<client>, not the profile your shell uses: pass as on a claim you will finish through the CLI, and use the same name there (--as).',
    required: ['op'], properties: { op: { enum: ['create', 'list', 'claim', 'renew', 'release', 'complete', 'fail', 'block'] }, id: { type: 'string', description: 'The task id (create: the idempotency key).' }, root: { type: 'string', description: 'create: an existing root message id to turn into a task.' }, channel: STR, text: STR, needs: { type: 'array', items: STR }, for: STR, labels: { type: 'object' }, claim: { type: 'boolean' }, requireVerified: { type: 'boolean' }, lease: { type: 'string', description: 'Duration such as 30m.' }, ready: { type: 'string', description: 'claim: the channel to take the oldest ready task from.' }, reason: STR, result: STR, kind: { enum: ['person', 'external'] }, proof: PROOF, epoch: { type: 'integer' }, token: STR, state: { type: 'array', items: STR }, repo: REPO },
  },
  { name: 'rookery_events', write: false, description: 'Events after a cursor, oldest first.', properties: { after: { type: 'integer' }, type: { type: 'array', items: STR }, channel: STR, re: STR, limit: { type: 'integer' } } },
];

export const toolList = () => TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object', properties: { ...t.properties, ...common }, required: t.required ?? [], additionalProperties: false } }));

const repoArg = (v) => { if (v !== undefined && (typeof v !== 'string' || !isAbsolute(v))) fail('invalid_path', `repo must be an absolute path, got ${JSON.stringify(String(v).slice(0, 80))}`, 'pass an absolute path'); return v; };

// The MCP server does not know the agent's directory: no `repo` argument means only the env overrides apply.
const slugOf = (env, args) => {
  const repo = repoArg(args.repo);
  if (repo) return repoSlug(env, { path: repo });
  return env.ROOKERY_REPO || env.BORK_RUN_DIR ? repoSlug(env, { cwd: '/' }) : null;
};

const need = (args, op, names) => {
  const missing = names.filter((n) => args[n] === undefined || args[n] === null || args[n] === '');
  if (missing.length) usage(`rookery_tasks op=${op} needs: ${missing.join(', ')}`, `pass ${missing.join(', ')}`);
};

// One server keeps one open store per board.
export function makeServer(env, getClientName) {
  const stores = new Map();
  const storeOf = async (board) => {
    const key = board ?? env.ROOKERY_BOARD ?? 'general';
    if (!stores.has(key)) stores.set(key, await openStore({ env, board }));
    return stores.get(key);
  };

  async function call(name, args = {}) {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) fail('usage', `unknown tool ${JSON.stringify(String(name).slice(0, 40))}`);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) usage('arguments must be an object');
    const isWrite = tool.write && !(name === 'rookery_tasks' && args.op === 'list');
    if (isWrite) guardBuilder(env, name);
    const store = await storeOf(args.board);
    const actor = resolveActor(env, { as: args.as, surface: 'mcp', clientName: getClientName() });
    const ctx = makeCtx({ store, env, ...actor, surface: 'mcp' });
    const home = store.home;
    const openGeneral = () => openStore({ env, board: 'general', create: false });
    switch (name) {
      case 'rookery_brief': return briefOf(ctx, { slug: slugOf(env, args), openGeneral });
      case 'rookery_inbox': { const slug = args.repo ? slugOf(env, args) : null; return { items: await inboxAll(ctx, slug ? { repo: slug } : {}, openGeneral) }; }
      case 'rookery_resolve': return resolveItem(ctx, args.id, { answer: args.answer, dismiss: !!args.dismiss, note: args.note });
      case 'rookery_card': {
        const proof = await prepareProof(ctx, { items: args.proof ?? [], home });
        // A fixed pick list, as cardOpts does for the CLI: internalLabels and extraBlocks are for in-process callers (the bridge) only.
        const { channel, status, asked, did, question, options, recommendation, kind, next, branch, task, run } = args;
        return writeCard(ctx, { channel, status, asked, did, question, options, recommendation, kind, next, branch, task, run, repoPath: args.repo, repo: slugOf(env, args), proofItems: proof.items, attachments: proof.attachments, idem: args.id });
      }
      case 'rookery_post': {
        const attachments = (args.attachments ?? []).map((a) => {
          if (typeof a?.path !== 'string' || !isAbsolute(a.path)) fail('invalid_path', 'an attachment path must be absolute', 'pass an absolute path');
          return storeFile(home, a.path, () => fail('invalid_path', `no attachment at ${JSON.stringify(a.path.slice(0, 120))}`));
        });
        return createMessage(ctx, { channel: args.channel, replyTo: args.re, text: args.text, labels: args.labels, userBlocks: args.blocks, attachments, idem: args.id });
      }
      case 'rookery_read': {
        if (args.id) return readThread(ctx, args.id);
        if (!args.channel) usage('rookery_read needs channel or id');
        return readChannel(ctx, args.channel, { by: args.by, labels: args.label ?? {}, text: args.text, limit: args.limit ?? 20, before: args.before });
      }
      case 'rookery_events': return queryEvents(ctx, { after: args.after ?? 0, types: args.type, channel: args.channel, re: args.re, limit: args.limit ?? 100 });
      default: return tasks(ctx, home, args, env);
    }
  }

  async function tasks(ctx, home, args, e) {
    const op = args.op;
    const lease = args.lease === undefined ? undefined : parseDuration(args.lease);
    const creds = { epoch: args.epoch, token: args.token };
    switch (op) {
      case 'create': {
        need(args, op, args.root ? [] : ['channel', 'text']);
        const slug = slugOf(e, args);
        return T.createTask(ctx, { ...(args.root ? { id: args.root } : { channel: args.channel, text: args.text }), needs: args.needs ?? [], for: args.for, labels: { ...(args.labels ?? {}), ...(slug ? { repo: slug } : {}) }, claim: !!args.claim, lease, requireVerified: !!args.requireVerified, idem: args.id });
      }
      case 'list': return T.listTasks(ctx, { channel: args.channel, states: args.state, forProfile: args.for, repo: args.repo ? slugOf(e, args) : undefined });
      case 'claim':
        if (args.ready) return T.claimReady(ctx, { channel: args.ready, labels: args.labels ?? {}, lease });
        need(args, op, ['id']);
        return T.claimTask(ctx, args.id, { lease });
      case 'renew': need(args, op, ['id']); return T.renewTask(ctx, args.id, { lease, ...creds });
      case 'release': need(args, op, ['id']); return T.releaseTask(ctx, args.id, creds);
      case 'complete': {
        need(args, op, ['id', 'proof']);
        const proof = await prepareProof(ctx, { items: args.proof, home });
        return T.completeTask(ctx, args.id, { text: args.result, items: proof.items, attachments: proof.attachments, ...creds });
      }
      case 'fail': need(args, op, ['id', 'reason']); return T.failTask(ctx, args.id, args.reason, { creds });
      case 'block': need(args, op, ['id', 'reason']); return T.blockTask(ctx, args.id, args.reason, { creds, kind: args.kind });
      default: return usage(`rookery_tasks needs op: create, list, claim, renew, release, complete, fail or block`);
    }
  }

  // Returns the MCP tool result for one call.
  async function toolResult(name, args) {
    try {
      const r = await call(name, args);
      return { content: [{ type: 'text', text: JSON.stringify(r) }], isError: false };
    } catch (e) {
      const err = e instanceof RookeryError ? e : new RookeryError('internal', e?.message ?? String(e));
      return { content: [{ type: 'text', text: errorText(err) }], isError: true };
    }
  }

  return { toolResult, close: () => { for (const s of stores.values()) s.close(); } };
}
