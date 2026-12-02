// actor.mjs — who is writing (CLI and MCP resolution orders) and which repo a command is about.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fail } from './errors.mjs';
import { rookeryHome } from './store.mjs';
import { checkProfile, jparse, segment } from './util.mjs';

const sanitize = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9:._-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 56);
// A session id follows a letter-first prefix, so its own leading digits stay.
const session = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 8) || 'session';

// CLI order (R3): --as, ROOKERY_PROFILE, the two session ids, an agent marker, and `user` only with no marker.
// surface 'mcp' ends in mcp:<clientInfo.name> and never in `user`. Returns { actor, step, explicit }.
// bridge:* is the bridge's own actor and is never resolved from --as or a profile, because the guard on run and q trusts it.
const profile = (p) => {
  const name = checkProfile(p);
  if (name.startsWith('bridge:')) fail('invalid_profile', `${name} is reserved for the desk bridge`, 'pick another profile name');
  return name;
};

export function resolveActor(env, { as, surface = 'cli', clientName } = {}) {
  if (as !== undefined && as !== null && as !== '') return { actor: profile(as), step: '--as', explicit: true };
  if (env.ROOKERY_PROFILE) return { actor: profile(env.ROOKERY_PROFILE), step: 'ROOKERY_PROFILE', explicit: false };
  if (env.CLAUDE_CODE_SESSION_ID) return { actor: `claude:${session(env.CLAUDE_CODE_SESSION_ID)}`, step: 'CLAUDE_CODE_SESSION_ID', explicit: false };
  if (env.CODEX_SESSION_ID) return { actor: `codex:${session(env.CODEX_SESSION_ID)}`, step: 'CODEX_SESSION_ID', explicit: false };
  if (surface === 'mcp') {
    const name = sanitize(clientName);
    return { actor: `mcp:${name || 'client'}`, step: 'MCP clientInfo.name', explicit: false };
  }
  if (env.CLAUDECODE) return { actor: 'agent:claude', step: 'CLAUDECODE', explicit: false };
  if (Object.keys(env).some((k) => k.startsWith('CODEX_'))) return { actor: 'agent:codex', step: 'CODEX_*', explicit: false };
  if (env.OFFLOAD_HANDOFF) return { actor: 'agent:builder', step: 'OFFLOAD_HANDOFF', explicit: false };
  return { actor: 'user', step: 'no agent marker', explicit: false };
}

// Builders never write. One check, called by the CLI for each write verb and by the MCP server for each write tool.
export function guardBuilder(env, what) {
  if (env.OFFLOAD_HANDOFF) fail('builder_refused', `${what} refused: OFFLOAD_HANDOFF is set, so this process is a builder and must not write`, 'Report through the offload handoff');
}

// ---- repo slug ----------------------------------------------------------------------------------------

const normalize = (s) => segment(s);

function readMap(env) {
  const m = jparse((() => { try { return readFileSync(join(rookeryHome(env), 'repos.json'), 'utf8'); } catch { return ''; } })(), null);
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

// Steps 4 and 5: the alias map, else the basename.
function slugOfPath(env, abs) {
  const mapped = readMap(env)[abs];
  return normalize(typeof mapped === 'string' && mapped ? mapped : basename(abs));
}

// The main worktree of a path: the parent of git's common dir. The child environment is an explicit allowlist.
function mainWorktree(env, path) {
  const r = spawnSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  if (r.error || r.status !== 0) return null;
  const common = r.stdout.trim();
  return common && isAbsolute(common) ? dirname(common) : null;
}

// Returns the slug, or null when no step finds one. `path` is an explicit --repo path; `cwd` the default.
export function repoSlug(env, { path, cwd = process.cwd() } = {}) {
  if (env.ROOKERY_REPO) {
    return isAbsolute(env.ROOKERY_REPO) ? slugOfPath(env, resolve(env.ROOKERY_REPO)) : normalize(env.ROOKERY_REPO);
  }
  if (!path && env.BORK_RUN_DIR) {
    const rec = jparse((() => { try { return readFileSync(join(env.BORK_RUN_DIR, 'run.json'), 'utf8'); } catch { return ''; } })(), null);
    if (rec && typeof rec.repo === 'string' && isAbsolute(rec.repo) && !['done', 'failed'].includes(rec.state)) return slugOfPath(env, rec.repo);
  }
  const base = resolve(path || cwd);
  const main = mainWorktree(env, base);
  if (main) return slugOfPath(env, main);
  return path ? slugOfPath(env, base) : null;
}

// The bridge: steps 1, 4 and 5 on a run's own repo path, with no git spawn.
export function slugOfRunRepo(env, repo) {
  if (env.ROOKERY_REPO) return repoSlug(env, {});
  return typeof repo === 'string' && isAbsolute(repo) ? slugOfPath(env, repo) : null;
}

export const needRepo = (slug) => slug || fail('no_repo', 'no repo slug could be found', 'pass a channel or --repo <path>');
