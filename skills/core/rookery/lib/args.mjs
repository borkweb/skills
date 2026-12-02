// args.mjs — one argument parser for every verb. An option takes the next token as its value whatever it looks like;
// `--` ends the options and the rest is kept apart (tasks run -- argv).
import { usage } from './errors.mjs';

export const GLOBAL = { vals: ['name', 'as'], bools: ['json', 'ensure', 'help'] };

export function parseArgs(spec, argv) {
  const o = { _order: [] };
  const pos = [];
  let rest = null;
  const vals = new Set([...(spec.vals ?? []), ...GLOBAL.vals]);
  const bools = new Set([...(spec.bools ?? []), ...GLOBAL.bools]);
  const multi = new Set(spec.multi ?? []);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') { rest = argv.slice(i + 1); break; }
    const m = /^--([a-z][a-z-]*)(?:=([\s\S]*))?$/.exec(tok);
    if (tok === '-h') { o.help = true; continue; }
    if (!m) { pos.push(tok); continue; }
    const [, name, inline] = m;
    if (bools.has(name)) { o[name] = true; continue; }
    if (!vals.has(name) && !multi.has(name)) usage(`unknown option --${name}`);
    const value = inline ?? argv[++i];
    if (value === undefined) usage(`--${name} needs a value`);
    o._order.push([name, value]);
    if (multi.has(name)) (o[name] ??= []).push(value); else o[name] = value;
  }
  return { o, pos, rest };
}

export function checkPos(spec, pos, verb) {
  const [min, max] = spec.pos ?? [0, 0];
  if (pos.length < min || pos.length > max) usage(`${verb}: expected ${min === max ? min : `${min} to ${max === Infinity ? 'any number of' : max}`} argument(s), got ${pos.length}`);
}

export const helpText = (verb, spec) => {
  const opts = [...(spec.vals ?? []), ...(spec.multi ?? [])].map((n) => `--${n} <v>`).concat((spec.bools ?? []).map((n) => `--${n}`));
  return `usage: rookery ${verb} ${spec.args ?? ''}\n${spec.summary}\noptions: ${[...opts, '--json', '--name <board>', '--ensure', '--as <profile>'].join(' ')}\n`;
};
