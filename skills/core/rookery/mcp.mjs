#!/usr/bin/env node
// mcp.mjs — rookery as a stdio MCP server: newline-delimited JSON-RPC 2.0, no dependencies. Only protocol messages go to
// stdout. The store opens on the first tool call, so a session that never uses rookery creates no files.
import { createInterface } from 'node:readline';
import { makeServer, toolList } from './lib/tools.mjs';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26'];
let clientName = '';
const server = makeServer(process.env, () => clientName);

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const reply = (id, result) => send({ id, result });
const error = (id, code, message) => send({ id, error: { code, message } });

async function handle(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') { error(msg?.id ?? null, -32600, 'Invalid Request'); return; }
  const { id, method, params } = msg;
  const isNotification = id === undefined;
  switch (method) {
    case 'initialize': {
      clientName = String(params?.clientInfo?.name ?? '');
      const v = params?.protocolVersion;
      reply(id, { protocolVersion: SUPPORTED.includes(v) ? v : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'rookery', version: '1' } });
      return;
    }
    case 'ping': if (!isNotification) reply(id, {}); return;
    case 'tools/list': reply(id, { tools: toolList() }); return;
    case 'tools/call': reply(id, await server.toolResult(params?.name, params?.arguments ?? {})); return;
    default:
      if (!isNotification && !method.startsWith('notifications/')) error(id, -32601, `Method not found: ${method.slice(0, 80)}`);
  }
}

const rl = createInterface({ input: process.stdin });
let queue = Promise.resolve();
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { queue = queue.then(() => error(null, -32700, 'Parse error')); return; }
  queue = queue.then(() => handle(msg)).catch((e) => { process.stderr.write(`rookery mcp: ${e?.message ?? e}\n`); });
});
rl.on('close', () => { queue.finally(() => { server.close(); }); });
