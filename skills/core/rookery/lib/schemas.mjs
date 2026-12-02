// schemas.mjs — the JSON Schema subset, the two built-in schemas and the schema registry.
import { fail } from './errors.mjs';
import { emit, iso, write } from './model.mjs';
import { jparse, parseSchemaRef } from './util.mjs';

const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'const', 'items', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'pattern']);

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const isType = (v, t) => (t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeOf(v) === t);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Create-time check: a keyword outside the subset fails, so nobody believes it is enforced when it is not.
export function checkDefinition(def, path = '$') {
  if (!def || typeof def !== 'object' || Array.isArray(def)) fail('invalid_schema', `${path}: a schema is a JSON object`);
  for (const [k, v] of Object.entries(def)) {
    if (!KEYWORDS.has(k)) fail('invalid_schema', `${path}: keyword ${JSON.stringify(k)} is not supported`, `supported: ${[...KEYWORDS].join(', ')}`);
    if (k === 'type') {
      const list = Array.isArray(v) ? v : [v];
      if (!list.length || !list.every((t) => TYPES.has(t))) fail('invalid_schema', `${path}.type: use ${[...TYPES].join(', ')}`);
    } else if (k === 'properties') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail('invalid_schema', `${path}.properties must be an object`);
      for (const [p, sub] of Object.entries(v)) checkDefinition(sub, `${path}.properties.${p}`);
    } else if (k === 'items') checkDefinition(v, `${path}.items`);
    else if (k === 'required') { if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) fail('invalid_schema', `${path}.required must be a list of names`); }
    else if (k === 'additionalProperties') { if (typeof v !== 'boolean') fail('invalid_schema', `${path}.additionalProperties must be true or false`); }
    else if (k === 'enum') { if (!Array.isArray(v)) fail('invalid_schema', `${path}.enum must be a list`); }
    else if (k === 'pattern') {
      try { new RegExp(v); } catch { fail('invalid_schema', `${path}.pattern is not a valid regular expression`); }
    } else if (k !== 'const' && !(typeof v === 'number' && Number.isFinite(v))) fail('invalid_schema', `${path}.${k} must be a number`);
  }
}

// Returns a list of error strings, empty when the data is valid.
export function validate(def, data, path = '$') {
  const errs = [];
  if (def.type !== undefined) {
    const list = Array.isArray(def.type) ? def.type : [def.type];
    if (!list.some((t) => isType(data, t))) return [`${path}: expected ${list.join(' or ')}, got ${typeOf(data)}`];
  }
  if (def.enum && !def.enum.some((e) => same(e, data))) errs.push(`${path}: not one of ${JSON.stringify(def.enum)}`);
  if ('const' in def && !same(def.const, data)) errs.push(`${path}: must equal ${JSON.stringify(def.const)}`);
  if (typeof data === 'string') {
    if (def.minLength !== undefined && data.length < def.minLength) errs.push(`${path}: shorter than ${def.minLength}`);
    if (def.maxLength !== undefined && data.length > def.maxLength) errs.push(`${path}: longer than ${def.maxLength}`);
    if (def.pattern !== undefined && !new RegExp(def.pattern).test(data)) errs.push(`${path}: does not match ${def.pattern}`);
  }
  if (typeof data === 'number') {
    if (def.minimum !== undefined && data < def.minimum) errs.push(`${path}: below ${def.minimum}`);
    if (def.maximum !== undefined && data > def.maximum) errs.push(`${path}: above ${def.maximum}`);
  }
  if (Array.isArray(data)) {
    if (def.minItems !== undefined && data.length < def.minItems) errs.push(`${path}: fewer than ${def.minItems} items`);
    if (def.maxItems !== undefined && data.length > def.maxItems) errs.push(`${path}: more than ${def.maxItems} items`);
    if (def.items) data.forEach((x, i) => errs.push(...validate(def.items, x, `${path}[${i}]`)));
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const r of def.required ?? []) if (!(r in data)) errs.push(`${path}: missing ${r}`);
    for (const [p, sub] of Object.entries(def.properties ?? {})) if (p in data) errs.push(...validate(sub, data[p], `${path}.${p}`));
    if (def.additionalProperties === false) for (const k of Object.keys(data)) if (!(k in (def.properties ?? {}))) errs.push(`${path}: unexpected ${k}`);
  }
  return errs;
}

// ---- built-in schemas -------------------------------------------------------------------------------------

const PROOF_ITEM = {
  type: 'object',
  required: ['kind', 'summary'],
  properties: {
    kind: { enum: ['command', 'file', 'url', 'note'] }, summary: { type: 'string', minLength: 1, maxLength: 500 },
    command: { type: 'string' }, exitCode: { type: 'integer' }, output: { type: 'string', maxLength: 4000 }, outputFile: { type: 'object' },
    file: { type: 'object', required: ['id', 'name', 'type', 'size', 'sha256'] }, url: { type: 'string' }, verified: { type: 'boolean' },
  },
  additionalProperties: false,
};

export const BUILTIN = {
  'rookery-proof@1': { name: 'rookery-proof', version: 1, description: 'One proof item: a command, file, url or note.', definition: PROOF_ITEM },
  'rookery-handoff@1': {
    name: 'rookery-handoff', version: 1, description: 'A handoff card.',
    definition: {
      type: 'object',
      required: ['asked', 'did', 'status'],
      properties: {
        asked: { type: 'string', minLength: 1, maxLength: 2000 }, did: { type: 'string', minLength: 1, maxLength: 4000 },
        status: { enum: ['done', 'in-progress', 'blocked', 'needs-decision', 'failed'] },
        proof: { type: 'array', maxItems: 20, items: PROOF_ITEM },
        ask: { type: 'object', required: ['question'], properties: { kind: { enum: ['decision', 'review', 'unblock', 'info'] }, question: { type: 'string', minLength: 1 }, options: { type: 'array', items: { type: 'object', required: ['label'], properties: { label: { type: 'string', minLength: 1 }, description: { type: 'string' } }, additionalProperties: false } }, recommendation: { type: 'string' } }, additionalProperties: false },
        next: { type: 'string', maxLength: 2000 }, repo: { type: 'string' }, repoPath: { type: 'string' }, branch: { type: 'string' }, run: { type: 'string' }, task: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
};

export const isReservedName = (name) => name.startsWith('rookery-');

export function getSchema(store, name, version) {
  const built = BUILTIN[`${name}@${version}`];
  if (built) return built;
  const r = store.get('SELECT * FROM schemas WHERE name = ? AND version = ?', name, version);
  return r ? { name: r.name, version: r.version, description: r.description ?? '', definition: jparse(r.definition, {}) } : null;
}

export function needSchema(store, ref) {
  const { name, version } = parseSchemaRef(ref);
  const s = getSchema(store, name, version);
  if (!s) fail('schema_not_found', `no schema ${ref}`, 'create it with rookery schemas create <name@version> --file <path>');
  return s;
}

// Check block data against its schema; the block is { schema, version, data }.
export function checkBlockData(schema, data) {
  const errs = validate(schema.definition, data);
  if (errs.length) fail('invalid_block', `data does not match ${schema.name}@${schema.version}: ${errs.slice(0, 3).join('; ')}`, `see rookery schemas inspect ${schema.name}@${schema.version}`);
}

export function createSchema(ctx, ref, definition, description = '') {
  const { name, version } = parseSchemaRef(ref);
  if (isReservedName(name)) fail('reserved_schema', `${name} is a built-in schema namespace`, 'pick another name; rookery- schemas are written only by rookery');
  checkDefinition(definition);
  return write(ctx, () => {
    const existing = ctx.store.get('SELECT * FROM schemas WHERE name = ? AND version = ?', name, version);
    if (existing) {
      if (JSON.stringify(sortKeys(jparse(existing.definition, null))) === JSON.stringify(sortKeys(definition))) return { schema: schemaOf(existing), created: false, cursor: ctx.cursor };
      fail('schema_immutable', `${name}@${version} already exists with a different definition`, 'publish the change as a new version');
    }
    ctx.store.run('INSERT INTO schemas (name, version, definition, description, created_at) VALUES (?, ?, ?, ?, ?)', name, version, JSON.stringify(definition), description ?? '', iso(ctx.now()));
    emit(ctx, 'schema.created', { payload: { name, version } });
    return { schema: schemaOf(ctx.store.get('SELECT * FROM schemas WHERE name = ? AND version = ?', name, version)), created: true, cursor: ctx.cursor };
  });
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
const schemaOf = (r) => ({ name: r.name, version: r.version, description: r.description ?? '', definition: jparse(r.definition, {}) });

export function listSchemas(store) {
  const own = store.all('SELECT * FROM schemas ORDER BY name, version').map(schemaOf);
  return [...Object.values(BUILTIN), ...own];
}

