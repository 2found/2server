// What the launcher and `2srv upgrade` share. npm replaces the package directory
// in place and a running command still loads files from it, so an update waits
// for running commands and a new command waits for an update.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { homedir } = require('node:os');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '..');
// The npm prefix of a global install. Undefined for a checkout, `npm link`, a
// project dependency and other package managers: those never update themselves.
const prefix = /^(.+)\/lib\/node_modules\/@2server\/cli$/.exec(root)?.[1];

const dir = join(homedir(), '.local', 'state', '2server-cli');
const file = name => join(dir, name);
const running = file('running');
const every = 6 * 3600_000, retry = 10 * 60_000;

function read(name) {
  try { return fs.readFileSync(file(name), 'utf8').trim(); } catch { return ''; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
const updating = () => { const pid = Number(read('lock')); return pid > 0 && alive(pid); };

// Other commands that run now. A killed launcher leaves its file behind, and a
// day later its pid may belong to something else.
function others() {
  let names = [];
  try { names = fs.readdirSync(running); } catch {}
  return names.map(Number).filter(pid => {
    const path = join(running, String(pid));
    try {
      if (alive(pid) && Date.now() - fs.statSync(path).mtimeMs < 24 * 3600_000) return true;
      fs.rmSync(path, { force: true });
    } catch {}
    return false;
  });
}

function lock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(file('lock'), String(process.pid), { flag: 'wx', mode: 0o600 }); return true; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (updating()) return false;
      fs.rmSync(file('lock'), { force: true });
    }
  }
  return false;
}
const unlock = () => fs.rmSync(file('lock'), { force: true });

function automatic() {
  const ci = process.env.CI;
  return !!prefix && (!ci || ci === 'false') && !fs.existsSync(file('off'));
}
// Makes the next look due `ms` from now.
function lookAgainIn(ms) {
  const at = new Date(Date.now() - every + ms);
  fs.writeFileSync(file('checked'), '', { mode: 0o600 });
  fs.utimesSync(file('checked'), at, at);
}

// Runs before a command; returns what to run after it. Nothing here may stop a
// command, so a state directory that cannot be written means no updates.
function enter(args) {
  if (!prefix) return () => {};
  const mine = join(running, String(process.pid)), upgrade = args[0] === 'upgrade';
  try {
    fs.mkdirSync(running, { recursive: true, mode: 0o700 });
    // First say that this command runs, then look for an update; the update
    // does the two in the other order, so one of them always sees the other.
    if (!upgrade) fs.writeFileSync(mine, '', { mode: 0o600 });
    if (updating()) {
      console.error('2srv is installing an update; this command starts when it is done.');
      const pause = new Int32Array(new SharedArrayBuffer(4));
      // Longer than the install may take, see src/cli/upgrade.ts.
      for (const until = Date.now() + 150_000; updating() && Date.now() < until;) Atomics.wait(pause, 0, 0, 200);
    }
    const notice = read('notice');
    if (notice) { fs.rmSync(file('notice'), { force: true }); console.error(notice); }
  } catch {}
  return () => {
    try {
      fs.rmSync(mine, { force: true });
      if (upgrade || !automatic()) return;
      const last = fs.existsSync(file('checked')) ? fs.statSync(file('checked')).mtimeMs : 0;
      if (Date.now() - last < every) return;
      lookAgainIn(every);
      const log = fs.openSync(file('log'), 'w', 0o600);
      // From home: Bun would read the .env and bunfig.toml of the project.
      spawn('bun', [join(root, 'src/cli.ts'), 'upgrade', '--background'], { cwd: homedir(), detached: true, stdio: ['ignore', log, log] })
        .on('error', () => {}).unref();
    } catch {}
  };
}

module.exports = { root, prefix, dir, file, read, retry, others, lock, unlock, automatic, lookAgainIn, enter };
