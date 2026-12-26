#!/usr/bin/env -S node --
// `--` stops Node from reading the CLI's own --env-file as a Node option.
const { spawnSync } = require('node:child_process');
const { resolve } = require('node:path');
const { enter } = require('./updates.cjs');
const args = process.argv.slice(2);
const leave = enter(args);
const result = spawnSync('bun', [resolve(__dirname, '../src/cli.ts'), ...args], { stdio: 'inherit' });
leave();
if (result.error) {
  console.error('2server requires Bun >= 1.3 on PATH. Install Bun, then rerun 2srv (or the 2server alias).');
  process.exit(1);
}
process.exit(result.status ?? 1);
