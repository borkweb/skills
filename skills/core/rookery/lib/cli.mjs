// cli.mjs — argument handling, the builder guard, store opening, output and error formatting for rookery.mjs.
import { fileURLToPath } from 'node:url';
import { guardBuilder, resolveActor } from './actor.mjs';
import { GLOBAL, checkPos, helpText, parseArgs } from './args.mjs';
import { RookeryError, errorText, fail, usage } from './errors.mjs';
import { storeFile } from './files.mjs';
import { makeCtx } from './model.mjs';
import { openStore } from './store.mjs';
import { VERBS, WRITE_VERBS } from './verbs.mjs';

const RUNNER = fileURLToPath(new URL('../rookery.mjs', import.meta.url));
const TASK_SUBS = new Set(['create', 'list', 'claim', 'run', 'renew', 'release', 'complete', 'fail', 'block', 'unblock', 'reopen', 'assign', 'needs', 'cancel']);
const SCHEMA_SUBS = new Set(['create', 'inspect', 'list']);

const TOP_HELP = () => `usage: rookery <verb> [args] [--json] [--name <board>] [--ensure] [--as <profile>]
verbs:
${[...new Set(Object.keys(VERBS).map((k) => k.split(' ')[0]))].map((v) => `  ${v}`).join('\n')}
Run rookery <verb> --help for a verb's options.
`;

function findVerb(argv) {
  const [v, ...rest] = argv;
  if (v === 'tasks') return TASK_SUBS.has(rest[0]) ? { key: `tasks ${rest[0]}`, args: rest.slice(1) } : { key: 'tasks list', args: rest };
  if (v === 'schemas') return SCHEMA_SUBS.has(rest[0]) ? { key: `schemas ${rest[0]}`, args: rest.slice(1) } : usage('schemas needs create, inspect or list');
  return { key: v, args: rest };
}

function printError(e, json) {
  if (json) process.stderr.write(`${JSON.stringify({ reason: e.code, message: e.message, hint: e.hint ?? null, next: e.hint ? [e.hint] : [] })}\n`);
  else process.stderr.write(`rookery: ${e.code}: ${e.message}${e.hint ? `\nhint: ${e.hint}` : ''}\n`);
}

// Returns the exit code. Never throws.
export async function main(argv, env = process.env) {
  const json = argv.includes('--json');
  let store = null;
  try {
    if (!argv.length || ['--help', '-h', 'help'].includes(argv[0])) { process.stdout.write(TOP_HELP()); return 0; }
    const { key, args } = findVerb(argv);
    const verb = VERBS[key];
    if (!verb) usage(`unknown verb ${JSON.stringify(String(key).slice(0, 40))}`, 'rookery --help');
    const { o, pos, rest } = parseArgs(verb, args);
    if (o.help) { process.stdout.write(helpText(key, verb)); return 0; }
    checkPos(verb, pos, key);
    // `tasks run` and `watch` handle the signals themselves: one must stop its child and release the claim, the other release its lease.
    if (!['tasks run', 'watch'].includes(key)) for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(sig, () => process.exit(code));
    if (WRITE_VERBS.has(key)) guardBuilder(env, key);
    const actor = resolveActor(env, { as: o.as });
    const open = (board, create = true) => openStore({ env, board, ensure: !!o.ensure, create });
    if (!verb.noStore && !(verb.checkOnly && o.check)) store = await open(o.name);
    const ctx = makeCtx({ store, env, ...actor });
    const c = {
      ctx, o, pos, rest, env, json,
      attach: (p) => storeFile(store.home, p, () => fail('invalid_path', `no attachment at ${JSON.stringify(String(p).slice(0, 120))}`, 'check the path')),
      openGeneral: () => openStore({ env, board: 'general', create: false }),
      open,
    };
    const result = await verb.run(c);
    const code = verb.exitOf ? verb.exitOf(result) : 0;
    if (!verb.exitOf || result.exit === undefined) {
      if (json) process.stdout.write(`${JSON.stringify(verb.jsonOf ? verb.jsonOf(result) : result)}\n`);
      else { const t = verb.human(result, c); if (t !== undefined && t !== '') process.stdout.write(`${t}\n`); }
    } else if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
    return code;
  } catch (e) {
    if (e instanceof RookeryError) { printError(e, json); return e.exit; }
    process.stderr.write(`rookery: internal: ${e?.message ?? e}\n`);
    if (env.ROOKERY_DEBUG) process.stderr.write(`${e?.stack}\n`);
    return 1;
  } finally {
    store?.close();
  }
}

export { RUNNER, errorText, GLOBAL };
