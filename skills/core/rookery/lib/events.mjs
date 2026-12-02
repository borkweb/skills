// events.mjs — events, tail and wait. A wait never polls in a loop for the agent: it reads PRAGMA data_version about
// every 250 ms, and wakes at the earliest lease expiry so a lapsed claim is seen.
import { fail } from './errors.mjs';
import { eventOf, lastCursor, messageRow, needMessage, rootOf, sweepExpired } from './model.mjs';
import { jparse, parseDuration } from './util.mjs';

export const POLL_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const channelMatch = (channel, want) => (want.endsWith('/') ? channel === want.slice(0, -1) || channel?.startsWith(want) : channel === want);

function matches(ctx, e, f) {
  if (f.types?.length && !f.types.includes(e.type)) return false;
  if (f.channel && !(e.message?.channel && channelMatch(e.message.channel, f.channel))) return false;
  if (f.re && (e.message ? (e.message.re ?? e.message.id) : null) !== f.re) return false;
  if (f.labels && Object.keys(f.labels).length) {
    const root = e.message ? messageRow(ctx.store, e.message.re ?? e.message.id) : null;
    const rootLabels = root ? jparse(root.labels, {}) : {};
    const own = e.message?.labels ?? {};
    if (!Object.entries(f.labels).every(([k, v]) => own[k] === v || rootLabels[k] === v)) return false;
  }
  return true;
}

export function queryEvents(ctx, { after = 0, types, channel, re, labels, limit = 100 } = {}) {
  const out = [];
  let cursor = Number(after);
  for (;;) {
    const rows = ctx.store.all('SELECT * FROM events WHERE cursor > ? ORDER BY cursor LIMIT 500', cursor);
    if (!rows.length) break;
    for (const r of rows) {
      cursor = Number(r.cursor);
      const e = eventOf(r);
      if (matches(ctx, e, { types, channel, re, labels })) { out.push(e); if (out.length >= limit) return { events: out, cursor: lastCursor(ctx.store), scanned: cursor }; }
    }
  }
  return { events: out, cursor: lastCursor(ctx.store), scanned: cursor };
}

// The start point of `wait <id>`: the root's thread, after the cursor of <id>'s own message.posted event.
export function threadStart(ctx, id) {
  const row = needMessage(ctx, id);
  const own = ctx.store.get("SELECT MIN(cursor) AS c FROM events WHERE message_id = ? AND type = 'message.posted'", id);
  return { re: rootOf(row), after: Number(own?.c ?? 0) };
}

// Sleep until the next poll; wake early at the earliest lease expiry so the sweep runs on time.
export async function pause(ctx, deadline) {
  const lease = ctx.store.get("SELECT MIN(claim_until) AS u FROM tasks WHERE state = 'claimed'")?.u;
  const now = Date.now();
  let ms = POLL_MS;
  if (lease !== null && lease !== undefined) ms = Math.min(ms, Math.max(5, lease - ctx.now() + 5));
  if (deadline !== undefined) ms = Math.min(ms, Math.max(0, deadline - now));
  if (ms > 0) await sleep(ms);
}

// Returns the first matching event after `after`, or null at the timeout. filter: { types, channel, re, labels }.
export async function waitEvent(ctx, { after, filter = {}, timeoutMs }) {
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  let cursor = after;
  let seenVersion = -1;
  for (;;) {
    sweepExpired(ctx);
    const v = ctx.store.dataVersion();
    if (v !== seenVersion || lastCursor(ctx.store) > cursor) {
      seenVersion = v;
      const { events, scanned } = queryEvents(ctx, { after: cursor, ...filter, limit: 1 });
      if (events.length) return events[0];
      cursor = Math.max(cursor, scanned);
    }
    if (deadline !== undefined && Date.now() >= deadline) return null;
    await pause(ctx, deadline);
  }
}

export const timeoutError = (what) => fail('timeout', `timeout: ${what}`, 'run the wait again; re-arm only on timeout');
export { parseDuration };
