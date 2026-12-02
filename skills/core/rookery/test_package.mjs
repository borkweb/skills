// test_package.mjs — structural checks: manifests, imports, the errors table and the docs (C15a-C15d, C19g).
import assert from 'node:assert';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const json = (p) => JSON.parse(read(p));
const sources = () => [...readdirSync(join(HERE, 'lib')).map((f) => join('lib', f)), 'rookery.mjs', 'mcp.mjs'].filter((f) => f.endsWith('.mjs'));

test('all four manifests list rookery in alphabetical position and agree on one version; Claude and Codex register the MCP server', () => {
  const manifests = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.grok-plugin/plugin.json', 'gemini-extension.json'].map(json);
  for (const m of manifests) {
    const i = m.skills.indexOf('./skills/core/rookery');
    assert.ok(i > 0, 'listed');
    assert.deepEqual([m.skills[i - 1], m.skills[i + 1]], ['./skills/core/review-security', './skills/core/session-budget']);
    assert.equal(m.version, manifests[0].version);
  }
  // Gemini reads gemini-extension.json itself and does not expand ${CLAUDE_PLUGIN_ROOT}, so it is a real file that matches the
  // Claude manifest in name, version, description and skills and carries no mcpServers (R12, C15a).
  assert.ok(!lstatSync(join(ROOT, 'gemini-extension.json')).isSymbolicLink(), 'gemini-extension.json is a real file');
  const [claude, , , gemini] = manifests;
  for (const k of ['name', 'version', 'description', 'skills']) assert.deepEqual(gemini[k], claude[k], k);
  assert.ok(!('mcpServers' in gemini), 'Gemini gets no MCP entry without proof of its format');
  assert.deepEqual(json('.claude-plugin/plugin.json').mcpServers, { rookery: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/skills/core/rookery/mcp.mjs'] } });
  assert.equal(json('.codex-plugin/plugin.json').mcpServers, './.mcp.codex.json');
  assert.ok(!existsSync(join(ROOT, '.mcp.json')), 'a repo-root .mcp.json would also be read as this repo\'s project config');
  const server = json('.mcp.codex.json').mcpServers.rookery;
  assert.deepEqual([server.command, server.args, server.cwd], ['node', ['./skills/core/rookery/mcp.mjs'], '.']);
  for (const v of ['HOME', 'PATH', 'AGENT_HANDOFFS_DIR', 'ROOKERY_HOME', 'ROOKERY_BOARD', 'ROOKERY_PROFILE', 'ROOKERY_REPO', 'CODEX_SESSION_ID', 'BORK_RUNS_HOME', 'OFFLOAD_HANDOFF']) assert.ok(server.env_vars.includes(v), v);
  assert.ok(existsSync(join(ROOT, 'skills/core/rookery/mcp.mjs')));
});

test('rookery imports only node builtins and relative files, loads node:sqlite in store.mjs alone and never strips the warning listeners', () => {
  for (const f of sources()) {
    const src = readFileSync(join(HERE, f), 'utf8');
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) assert.ok(m[1].startsWith('node:') || /^\.{1,2}\/[\w./-]+$/.test(m[1]), `${f} imports ${m[1]}`);
    assert.ok(!/removeAllListeners\(\s*['"]warning['"]/.test(src), `${f} must not remove the warning listeners`);
    if (!f.endsWith('store.mjs')) assert.ok(!/node:sqlite/.test(src.replace(/^\s*\/\/.*$/gm, '')), `${f} must not load node:sqlite`);
  }
  assert.ok(!existsSync(join(HERE, 'package.json')));
});

test('every error code in the source is in the errors table of board-mapping.md, and the table has none the source never emits', () => {
  const emitted = new Set();
  for (const f of sources()) {
    const src = readFileSync(join(HERE, f), 'utf8');
    for (const m of src.matchAll(/\bfail\(\s*'([a-z_]+)'/g)) emitted.add(m[1]);
    for (const m of src.matchAll(/\badd\(\s*'((?:invalid|insecure)_[a-z_]+)'/g)) emitted.add(m[1]);
    for (const m of src.matchAll(/\busage\(/g)) emitted.add('usage');
    // Every other emit site: a typed error built by hand (the MCP crash fallback) and the CLI's own stderr line.
    for (const m of src.matchAll(/new RookeryError\(\s*'([a-z_]+)'/g)) emitted.add(m[1]);
    for (const m of src.matchAll(/`rookery: ([a-z_]+): \$\{/g)) emitted.add(m[1]);
  }
  const table = read('skills/core/rookery/references/board-mapping.md').split('\n## Errors')[1];
  const documented = new Set(table.split('\n').filter((l) => l.startsWith('| `')).flatMap((l) => [...l.split('|')[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1])));
  assert.deepEqual([...emitted].filter((c) => !documented.has(c)).sort(), []);
  assert.deepEqual([...documented].filter((c) => !emitted.has(c)).sort(), []);
  assert.ok(emitted.has('task_state') && emitted.has('sqlite_unavailable') && emitted.has('internal'));
});

test('SKILL.md stays small, triggers on the phrases people say and points at the mapping; the README and sibling skills mention rookery', () => {
  const skill = read('skills/core/rookery/SKILL.md');
  assert.ok(statSync(join(HERE, 'SKILL.md')).size < 20_000);
  const desc = /^description:\s*"(.*)"$/m.exec(skill)[1];
  for (const phrase of ['write a handoff card', 'what is waiting on me', 'inbox', 'claim a task', 'catch me up on this repo', 'what was I doing here', 'rookery', 'Not a handoff document; for that, use handoff.']) assert.ok(desc.includes(phrase), phrase);
  assert.match(skill, /references\/board-mapping\.md/);
  assert.match(read('README.md'), /^\| \*\*rookery\*\* \|/m);
  assert.match(read('skills/core/handoff/SKILL.md'), /^description: .*use rookery\./m);
  assert.match(read('skills/core/desk/SKILL.md'), /Runs mirror into rookery\./);
  const mapping = read('skills/core/rookery/references/board-mapping.md');
  for (const item of ['Grants and access control', 'Sync with GitHub, Slack or Linear', 'Schedules', 'createMany', 'Web viewer and HTTP API', 'A SessionStart hook', 'A launchd service', 'Event pruning', 'Card writing inside', 'git-commit@1']) assert.ok(mapping.includes(item), item);
});
