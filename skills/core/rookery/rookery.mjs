#!/usr/bin/env node
// rookery — a local handoff ledger with Board's data model. CLI entry; see SKILL.md.
import { main } from './lib/cli.mjs';

for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(sig, () => process.exit(code));
process.exitCode = await main(process.argv.slice(2), process.env);
