#!/usr/bin/env -S node --
// `--` stops Node from reading the CLI's own --env-file as a Node option.
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const { resolve } = require('node:path');
const { enter } = require('./updates.cjs');
const args = process.argv.slice(2);
const leave = enter(args);
const child = spawn('bun', [resolve(__dirname, '../src/cli.ts'), ...args], { stdio: 'inherit' });
// The launcher passes a signal on and stays until the CLI has cleaned up: its
// pid also tells an update that a command still runs.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
const finish = status => { leave(); process.exit(status); };
child.on('error', () => {
  if (child.pid !== undefined) return; // a signal that could not be passed on
  console.error('2server requires Bun >= 1.3 on PATH. Install Bun, then rerun 2srv (or the 2server alias).');
  finish(1);
});
child.on('exit', (code, signal) => finish(code ?? 128 + constants.signals[signal]));
