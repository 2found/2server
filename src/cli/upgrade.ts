// `2srv upgrade`: installs the latest release over an npm global install. The
// launcher (bin/updates.cjs) starts it in the background with --background.
import { constants } from 'node:fs';
import { access,mkdir,rm,writeFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import updates from '../../bin/updates.cjs';
import type { CommandResult } from '../shared/cli/result';
import { progress } from '../shared/cli/output';
import { coded,usageError } from '../shared/domain/codes';
import { reasonOf } from '../shared/domain/errors';

const name = '@2server/cli';
const stable = /^\d+\.\d+\.\d+$/;
const byHand = (version: string) => `npm install -g ${name}@${version}`;

async function run(argv: string[], timeout: number): Promise<string> {
  const p = Bun.spawn(argv, {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout});
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${argv.slice(0, 2).join(' ')} failed: ${err.trim().split('\n').slice(0, 3).join(' ') || `exit ${code}`}`);
  return out.trim();
}
const installedVersion = async (): Promise<string> => (await Bun.file(join(updates.root, 'package.json')).json()).version;

async function latestVersion(): Promise<string> {
  const version = await run(['npm', 'view', `${name}@latest`, 'version'], 30_000);
  if (!stable.test(version)) throw new Error(`npm names no stable release: ${version.slice(0, 40)}`);
  return version;
}

// Together shorter than the launcher waits for the lock (bin/updates.cjs).
async function put(version: string): Promise<void> {
  await run(['npm', 'install', '-g', '--prefix', updates.prefix!, '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', `${name}@${version}`], 60_000);
  const found = await run([process.execPath, '--no-env-file', join(updates.root, 'src/cli.ts'), '--version'], 10_000);
  if (found !== version) throw new Error(`the installed CLI reports ${found}`);
}

// Before the install, so the time without a complete package stays short.
const download = (version: string) => run(['npm', 'cache', 'add', `${name}@${version}`], 120_000);

// Returns false when another command runs and nothing was changed.
async function install(from: string, to: string): Promise<boolean> {
  try { await access(dirname(updates.root), constants.W_OK); }
  catch { throw new Error(`no permission to write ${dirname(updates.root)}`); }
  if (!updates.lock()) return false;
  try {
    if (updates.others().length) return false;
    try { await put(to); }
    catch (error) {
      await put(from).catch(() => { throw new Error(`${reasonOf(error)}; ${from} could not be put back`); });
      throw new Error(`${reasonOf(error)}; ${from} is back in place`);
    }
    return true;
  } finally { updates.unlock(); }
}

async function background(): Promise<void> {
  if (!updates.automatic()) return;
  const current = await installedVersion(), latest = await latestVersion();
  if (Bun.semver.order(latest, current) <= 0 || updates.read('failed') === latest) return;
  await download(latest); // no network now is no verdict on the release
  try {
    if (!await install(current, latest)) { updates.lookAgainIn(updates.retry); return; }
    await writeFile(updates.file('notice'), `2srv was updated from ${current} to ${latest}. Changes: https://github.com/2found/2server/releases/tag/v${latest}\nTo stop automatic updates: 2srv upgrade --auto off`);
  } catch (error) {
    // Said once for a release; the next release is tried again.
    await writeFile(updates.file('failed'), latest);
    await writeFile(updates.file('notice'), `2srv ${latest} is available, but it could not be installed automatically: ${reasonOf(error)}\nInstall it with: ${byHand(latest)}`);
    throw error;
  }
}

export async function upgradeCommand(args: string[]): Promise<CommandResult> {
  const [flag, value, ...rest] = args;
  const result = (data: Record<string, unknown>, ...lines: string[]): CommandResult => ({command: 'upgrade', data, lines});
  if (flag === '--background' && !value) { await background(); return result({}); }
  if (flag === '--auto' && ['on', 'off'].includes(value!) && !rest.length) {
    await mkdir(updates.dir, {recursive: true, mode: 0o700});
    if (value === 'off') await writeFile(updates.file('off'), '');
    else await rm(updates.file('off'), {force: true});
    return result({automatic: updates.automatic()}, `Automatic updates are ${value}.`,
      ...(value === 'on' && !updates.prefix ? ['They only work for a CLI installed with npm install -g, and this one is not.'] : []));
  }
  if (flag && (flag !== '--check' || value)) throw usageError('upgrade takes --check, --auto on or --auto off', 'Run 2srv upgrade --help');
  const current = await installedVersion(), latest = await latestVersion(), automatic = updates.automatic();
  const newer = Bun.semver.order(latest, current) > 0;
  if (flag) return result({current, latest, automatic}, newer ? `2srv ${latest} is available; this is ${current}.` : `2srv ${current} is the latest release.`,
    `Automatic updates are ${automatic ? 'on' : 'off'}.`);
  if (!newer) return result({previous: current, version: current}, `2srv ${current} is the latest release.`);
  if (!updates.prefix) throw coded('E_FAILED', `2srv ${latest} is available, but this CLI was not installed with npm install -g`, {hint: `Update ${updates.root} with the tool that installed it`});
  await mkdir(updates.dir, {recursive: true, mode: 0o700});
  progress(`Installing 2srv ${latest}`);
  let done: boolean;
  try { await download(latest); done = await install(current, latest); }
  catch (error) { throw coded('E_FAILED', reasonOf(error), {hint: `Install it with: ${byHand(latest)}`}); }
  if (!done) throw coded('E_LOCKED', 'Another 2srv command or update is running on this machine', {retryable: true, hint: 'Run 2srv upgrade when it is done'});
  await rm(updates.file('failed'), {force: true});
  return result({previous: current, version: latest}, `2srv ${current} → ${latest}`, `Changes: https://github.com/2found/2server/releases/tag/v${latest}`);
}
