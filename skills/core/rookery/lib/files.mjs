// files.mjs — content-addressed attachments at <home>/files/<sha256>, mode 0600, copied before any transaction.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { fail } from './errors.mjs';
import { ensureDir } from './store.mjs';
import { MAX_FILE_BYTES, newToken } from './util.mjs';

const MIME = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.log': 'text/plain', '.json': 'application/json', '.html': 'text/html',
  '.diff': 'text/x-diff', '.patch': 'text/x-diff', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.csv': 'text/csv', '.xml': 'application/xml',
};
export const mimeOf = (name) => MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';

const filesDir = (home) => join(home, 'files');

function place(home, tmp, sha) {
  const dest = join(filesDir(home), sha);
  if (existsSync(dest)) rmSync(tmp, { force: true });
  else renameSync(tmp, dest);
  chmodSync(dest, 0o600);
  return dest;
}

// Store a buffer (a command's full output). Returns the attachment object.
export function storeBuffer(home, buf, name, type = 'text/plain') {
  if (buf.length > MAX_FILE_BYTES) fail('proof_too_large', `${name} is ${buf.length} bytes`, 'the limit is 25 MB; attach a smaller file or a summary');
  ensureDir(filesDir(home));
  const sha = createHash('sha256').update(buf).digest('hex');
  const tmp = join(filesDir(home), `.tmp-${process.pid}-${newToken()}`);
  writeFileSync(tmp, buf, { mode: 0o600 });
  place(home, tmp, sha);
  return { id: `file_${sha}`, name, type, size: buf.length, sha256: sha };
}

// Copy a file the caller names. A missing path is the caller's `missing` error.
export function storeFile(home, path, missing) {
  let st;
  try { st = statSync(path); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') missing(); throw e; }
  if (!st.isFile()) missing();
  if (st.size > MAX_FILE_BYTES) fail('proof_too_large', `${basename(path)} is ${st.size} bytes`, 'the limit is 25 MB; attach a smaller file or a summary');
  ensureDir(filesDir(home));
  const buf = readFileSync(path);
  return storeBuffer(home, buf, basename(path), mimeOf(path));
}

export const stored = (home, id) => {
  const m = /^file_([0-9a-f]{64})$/.exec(String(id));
  return m ? join(filesDir(home), m[1]) : null;
};
