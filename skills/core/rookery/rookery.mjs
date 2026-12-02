#!/usr/bin/env node
// rookery — a local handoff ledger with Board's data model. CLI entry; see SKILL.md.
import { main } from './lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2), process.env);
