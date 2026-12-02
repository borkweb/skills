// cards.mjs — a handoff card is a message with one rookery-handoff@1 block.
import { fail } from './errors.mjs';
import { createMessage } from './messages.mjs';
import { checkProofRules } from './proof.mjs';
import { BUILTIN, checkBlockData } from './schemas.mjs';
import { needRepo } from './actor.mjs';
import { cut } from './util.mjs';

const STATUSES = ['done', 'in-progress', 'blocked', 'needs-decision', 'failed'];
const KINDS = ['decision', 'review', 'unblock', 'info'];
const LIMITS = { asked: 2000, did: 4000, next: 2000 };

const str = (name, v, { required = false } = {}) => {
  if (v === undefined || v === null || v === '') { if (required) fail('invalid_card', `${name} is required`, 'a card needs asked, did and status'); return undefined; }
  if (typeof v !== 'string') fail('invalid_card', `${name} must be text`);
  if (LIMITS[name] && v.length > LIMITS[name]) fail('invalid_card', `${name} is ${v.length} characters`, `at most ${LIMITS[name]} characters`);
  return v;
};

// The block data of a card. proof is the list of prepared proof items.
export function cardData(o) {
  if (!STATUSES.includes(o.status)) fail('invalid_card', `status ${JSON.stringify(String(o.status).slice(0, 20))} is not one of ${STATUSES.join(', ')}`);
  const data = { asked: str('asked', o.asked, { required: true }), did: str('did', o.did, { required: true }), status: o.status };
  if ((o.proof ?? []).length > 20) fail('invalid_card', `${o.proof.length} proof items`, 'at most 20 proof items');
  if (o.proof?.length) data.proof = o.proof;
  const wantsAsk = o.question !== undefined || (o.options?.length ?? 0) > 0 || o.recommendation !== undefined || o.kind !== undefined;
  if (wantsAsk || ['blocked', 'needs-decision'].includes(o.status)) {
    const question = typeof o.question === 'string' ? o.question.trim() : '';
    if (!question) fail('invalid_card', `a ${o.status} card needs ask.question`, 'pass --question');
    const ask = { kind: o.kind ?? 'decision', question };
    if (!KINDS.includes(ask.kind)) fail('invalid_card', `ask kind ${JSON.stringify(String(ask.kind).slice(0, 20))} is not one of ${KINDS.join(', ')}`);
    if (o.options?.length) {
      const seen = new Set();
      ask.options = o.options.map((x) => {
        if (!x || typeof x.label !== 'string' || !x.label.trim()) fail('invalid_card', 'every option needs a non-empty label');
        if (seen.has(x.label)) fail('invalid_card', `duplicate option label ${JSON.stringify(x.label)}`);
        seen.add(x.label);
        return { label: x.label, description: typeof x.description === 'string' ? x.description : '' };
      });
    }
    if (o.recommendation !== undefined) {
      if (!ask.options?.some((x) => x.label === o.recommendation)) fail('invalid_card', 'recommendation must equal an option label', 'pass --option label=description for each option');
      ask.recommendation = o.recommendation;
    }
    data.ask = ask;
  }
  const next = str('next', o.next);
  if (next) data.next = next;
  for (const k of ['repo', 'repoPath', 'branch', 'run', 'task']) if (o[k]) data[k] = String(o[k]).slice(0, 500);
  checkBlockData(BUILTIN['rookery-handoff@1'], data);
  return data;
}

// Write a card. o.proofItems / o.attachments were prepared before this call. o.channel defaults to cards/<repo slug>.
export function writeCard(ctx, o) {
  const data = cardData({ ...o, proof: o.proofItems });
  checkProofRules(o.proofItems ?? [], { status: data.status });
  const channel = o.channel ?? `cards/${needRepo(o.repo)}`;
  const labels = { ...(o.repo ? { repo: o.repo } : {}), ...(o.labels ?? {}) };
  const internalLabels = { 'rookery.card': 'handoff', 'rookery.status': data.status, ...(data.ask ? { 'rookery.inbox': 'open' } : {}), ...(o.internalLabels ?? {}) };
  const first = data.did.split('\n')[0];
  return createMessage(ctx, {
    channel, text: `[${data.status}] ${cut(first, 300)}`, labels, internalLabels, idem: o.idem, attachments: o.attachments,
    blocks: [{ schema: 'rookery-handoff', version: 1, data }, ...(o.extraBlocks ?? [])],
  });
}


