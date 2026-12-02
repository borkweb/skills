// util.mjs — validators and small helpers shared by every module. Every rule here is a trust boundary.
import { randomBytes } from 'node:crypto';
import { fail, usage } from './errors.mjs';

export const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const LABEL_VALUE_RENDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const PROFILE_RE = /^[a-z][a-z0-9:._-]{0,63}$/;
export const BOARD_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const IDEM_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
export const SCHEMA_REF_RE = /^([a-z][a-z0-9._-]{0,63})@(\d{1,6})$/;
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
export const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;
export const MAX_TEXT = 10_000;
export const MAX_ATTACHMENTS = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export function checkChannel(ch) {
  if (typeof ch !== 'string' || !ch) fail('invalid_channel', 'a channel is required', 'segments of a-z 0-9 . _ - joined by /, at most 8');
  const parts = ch.split('/');
  if (parts.length > 8 || !parts.every((p) => SEGMENT_RE.test(p))) {
    fail('invalid_channel', `invalid channel ${JSON.stringify(ch.slice(0, 80))}`, 'up to 8 segments joined by /; each matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  }
  return ch;
}

export function checkLabelKey(k, { internal = false } = {}) {
  if (typeof k !== 'string' || !LABEL_KEY_RE.test(k)) fail('invalid_label', `invalid label key ${JSON.stringify(String(k).slice(0, 80))}`, 'a key matches ^[a-z0-9][a-z0-9_.-]{0,63}$');
  if (!internal && (k.startsWith('board.') || k.startsWith('rookery.'))) fail('reserved_label', `the label prefix of ${k} is reserved`, 'board. and rookery. keys are written only by rookery');
  return k;
}

export function checkLabelValue(v) {
  if (typeof v !== 'string' || Buffer.byteLength(v, 'utf8') > 256 || CONTROL.test(v)) fail('invalid_label', 'invalid label value', 'a value is at most 256 bytes of UTF-8 with no control characters');
  return v;
}

export function checkLabels(obj, opts) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) out[checkLabelKey(k, opts)] = checkLabelValue(v);
  return out;
}

export function checkProfile(p) {
  if (typeof p !== 'string' || !PROFILE_RE.test(p)) fail('invalid_profile', `invalid profile ${JSON.stringify(String(p).slice(0, 80))}`, 'a profile matches ^[a-z][a-z0-9:._-]{0,63}$');
  return p;
}

export function checkBoard(b) {
  if (typeof b !== 'string' || !BOARD_RE.test(b)) fail('usage', `invalid board name ${JSON.stringify(String(b).slice(0, 80))}`, 'a board name matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  return b;
}

export function checkIdemKey(k) {
  if (k === undefined || k === null) return null;
  if (typeof k !== 'string' || !IDEM_RE.test(k)) fail('usage', 'invalid idempotency key', 'a key matches ^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$');
  return k;
}

export function checkText(t, { required = false } = {}) {
  if (t === undefined || t === null) t = '';
  if (typeof t !== 'string') usage('text must be a string');
  if (t.length > MAX_TEXT) fail('text_too_long', `text is ${t.length} characters`, `at most ${MAX_TEXT} characters; put the rest in a file and attach it`);
  if (required && !t) usage('text is required');
  return t;
}

export function parseSchemaRef(ref) {
  const m = SCHEMA_REF_RE.exec(String(ref ?? ''));
  if (!m) usage(`invalid schema reference ${JSON.stringify(String(ref).slice(0, 80))}`, 'use name@version, for example my-check@1');
  return { name: m[1], version: Number(m[2]) };
}

// Durations: 30s, 30m, 12h, 1d, or a bare number of seconds.
export function parseDuration(text) {
  const m = /^(\d+)([smhd]?)$/.exec(String(text ?? '').trim());
  if (!m) fail('invalid_duration', `invalid duration ${JSON.stringify(String(text).slice(0, 40))}`, 'use 30s, 30m, 12h, 1d or a number of seconds');
  const n = Number(m[1]);
  const unit = { '': 1000, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
  return n * unit;
}

export const newId = (now = Date.now()) => `msg_${Math.floor(now).toString(36).padStart(9, '0')}${randomBytes(5).toString('hex')}`;
export const newToken = () => randomBytes(16).toString('hex');

export const clean = (s) => String(s ?? '').replace(CONTROL_G, '');
export const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const jparse = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

// Normalize free text into one channel segment (lower case, disallowed characters become -).
export function segment(text) {
  const s = String(text ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64);
  return s || null;
}

export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
