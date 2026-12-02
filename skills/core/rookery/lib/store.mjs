// store.mjs — the only module that touches node:sqlite. A board is one file: <home>/<board>.db.
//
// node:sqlite is loaded with a dynamic import() under a temporary process.emitWarning filter that drops only the
// SQLite ExperimentalWarning, so no rookery command prints it. Everything else here keeps the file private (0600,
// home 0700), opens it safely when several processes race on a new store, and runs each write in BEGIN IMMEDIATE.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fail } from './errors.mjs';
import { BOARD_RE } from './util.mjs';

export const SCHEMA_VERSION = 1;
export const DEFAULT_BOARD = 'general';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, text TEXT NOT NULL,
  re TEXT, reply_to TEXT, by TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', reactions TEXT NOT NULL DEFAULT '{}',
  attachments TEXT NOT NULL DEFAULT '[]', blocks TEXT NOT NULL DEFAULT '[]', revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, idem_key TEXT UNIQUE, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, seq);
CREATE INDEX IF NOT EXISTS messages_re ON messages(re);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, state TEXT NOT NULL, owner TEXT NOT NULL, for_profile TEXT, needs TEXT NOT NULL DEFAULT '[]',
  epoch INTEGER NOT NULL DEFAULT 0, token TEXT, claim_by TEXT, claim_until INTEGER, lease_ms INTEGER NOT NULL,
  result TEXT, reason TEXT, block_kind TEXT, require_verified INTEGER NOT NULL DEFAULT 0, idem_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state);
CREATE TABLE IF NOT EXISTS local_claims (
  profile TEXT NOT NULL, task_id TEXT NOT NULL, epoch INTEGER NOT NULL, token TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (profile, task_id)
);
CREATE TABLE IF NOT EXISTS events (
  cursor INTEGER PRIMARY KEY, type TEXT NOT NULL, created_at TEXT NOT NULL, actor TEXT, message_id TEXT,
  channel TEXT, re TEXT, payload TEXT NOT NULL, message TEXT
);
CREATE INDEX IF NOT EXISTS events_message ON events(message_id);
CREATE TABLE IF NOT EXISTS schemas (
  name TEXT NOT NULL, version INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE TABLE IF NOT EXISTS watchers (id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, failure_card TEXT);
CREATE TABLE IF NOT EXISTS runner (name TEXT PRIMARY KEY, holder TEXT NOT NULL, until INTEGER NOT NULL);
`;

// ---- homes, clock ---------------------------------------------------------------------------------------

export const handoffsDir = (env) => env.AGENT_HANDOFFS_DIR || join(env.HOME || homedir(), '.agent-handoffs');
export const rookeryHome = (env) => env.ROOKERY_HOME || join(handoffsDir(env), 'rookery');
export const runsHome = (env) => env.BORK_RUNS_HOME || join(handoffsDir(env), 'runs');

// One clock for all of rookery. ROOKERY_NOW (ISO time or epoch milliseconds) sets this value only, never timer lengths.
export function clock(env = process.env) {
  const raw = env.ROOKERY_NOW;
  if (raw === undefined || raw === '') return () => Date.now();
  const t = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!Number.isFinite(t)) fail('usage', `ROOKERY_NOW is not an ISO time or epoch milliseconds: ${JSON.stringify(raw.slice(0, 40))}`, 'unset ROOKERY_NOW');
  return () => t;
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

// ---- node:sqlite ---------------------------------------------------------------------------------------

let sqlite = null;

async function loadSqlite() {
  if (sqlite) return sqlite;
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) fail('node_too_old', `Node ${process.versions.node} is too old for rookery`, 'Install Node 22.13 or later');
  const orig = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/.test(String(warning))) return undefined;
    return orig.call(process, warning, ...rest);
  };
  try {
    sqlite = await import('node:sqlite');
  } catch (e) {
    fail('sqlite_unavailable', `node:sqlite cannot be loaded (${e.code ?? e.message})`, 'run rookery with a Node that has node:sqlite (22.13 or later) and without --no-experimental-sqlite');
  } finally {
    process.emitWarning = orig;
  }
  return sqlite;
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// A lock another process holds is not a sandbox: the hint says to retry, not to switch to the MCP tools.
const BUSY_HINT = 'another rookery process holds the store; run the command again in a moment';
const isBusy = (e) => /locked|busy/i.test(String(e?.message)) || /BUSY|LOCKED/.test(String(e?.errstr ?? ''));

// journal_mode switches can return SQLITE_BUSY without waiting on the busy handler; retry for a few seconds.
function retryBusy(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (let wait = 2; ;) {
    try { return fn(); } catch (e) {
      if (!isBusy(e) || Date.now() > end) throw e;
      sleepMs(wait);
      wait = Math.min(wait * 2, 50);
    }
  }
}

export class Store {
  constructor(db, file, home, board) {
    this.db = db;
    this.file = file;
    this.home = home;
    this.board = board;
    this.inTx = false;
    this.busyMs = 5000;
    this.stmts = new Map();
  }

  stmt(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }

  get(sql, ...p) { const r = this.stmt(sql).get(...p); return r === undefined ? null : { ...r }; }
  all(sql, ...p) { return this.stmt(sql).all(...p).map((r) => ({ ...r })); }
  run(sql, ...p) { return this.stmt(sql).run(...p); }
  dataVersion() { return this.db.prepare('PRAGMA data_version').get().data_version; }

  userVersion() { return this.db.prepare('PRAGMA user_version').get().user_version; }
  assertVersion() {
    const v = this.userVersion();
    if (v > SCHEMA_VERSION) fail('store_too_new', `the store is schema version ${v}; this rookery knows ${SCHEMA_VERSION}`, 'Update the bork plugin and restart the session');
  }

  // A write for work that has a next chance (the watcher's lease renewal): it never waits on a lock another process holds, so it
  // cannot stall the event loop for the busy time. Returns false when the store was busy.
  tryTx(fn) {
    const was = this.busyMs;
    this.busyMs = 0;
    this.db.exec('PRAGMA busy_timeout=0');
    try { this.tx(fn); return true; } catch (e) {
      if (e.code === 'store_unwritable') return false;
      throw e;
    } finally {
      this.busyMs = was;
      this.db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(was))}`);
    }
  }

  // One write: BEGIN IMMEDIATE, re-read user_version, run fn, COMMIT. Nothing slow runs inside fn.
  tx(fn) {
    if (this.inTx) return fn();
    try {
      retryBusy(() => this.db.exec('BEGIN IMMEDIATE'), this.busyMs);
    } catch (e) {
      if (isBusy(e)) fail('store_unwritable', `the store is busy: ${e.message}`, BUSY_HINT);
      throw e;
    }
    this.inTx = true;
    try {
      this.assertVersion();
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }
}

// Open (and on first use create) the store of one board. Returns null when create is false and there is no file.
export async function openStore({ env = process.env, board, ensure = false, create = true, busyMs = 5000 } = {}) {
  const name = board || env.ROOKERY_BOARD || DEFAULT_BOARD;
  if (!BOARD_RE.test(name)) fail('usage', `invalid board name ${JSON.stringify(name.slice(0, 80))}`, 'a board name matches ^[a-z0-9][a-z0-9._-]{0,63}$');
  const home = rookeryHome(env);
  const file = join(home, `${name}.db`);
  if (!existsSync(file)) {
    if (!create) return null;
    if (name !== DEFAULT_BOARD && !ensure) fail('board_not_found', `no board named ${name}`, 'Add --ensure to create it');
  }
  const { DatabaseSync } = await loadSqlite();
  let db;
  try {
    ensureDir(home);
    // Create the file private before SQLite opens it; SQLite gives -wal and -shm the same mode.
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyMs))}`);
    retryBusy(() => db.exec('PRAGMA journal_mode=WAL'), busyMs);
  } catch (e) {
    try { db?.close(); } catch { /* not open */ }
    if (e.code === 'ROOKERY' || e.exit) throw e;
    fail('store_unwritable', `cannot open the store ${file}: ${e.code ?? e.message}`, isBusy(e) ? BUSY_HINT : 'use the rookery MCP tools');
  }
  const store = new Store(db, file, home, name);
  store.busyMs = busyMs;
  try {
    store.assertVersion();
    if (store.userVersion() === 0) {
      store.tx(() => {
        if (store.userVersion() === 0) { db.exec(SCHEMA_SQL); db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`); }
      });
    }
  } catch (e) {
    store.close();
    if (e.exit) throw e;
    fail('store_unwritable', `cannot write the store ${file}: ${e.message}`, isBusy(e) ? BUSY_HINT : 'use the rookery MCP tools');
  }
  return store;
}
