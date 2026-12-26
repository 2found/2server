// `2srv server cleanup`: what every deploy does for one App at most 50 at a time
// (infrastructure/retention.ts), for the whole server and without that limit.
import { coded } from '../../../shared/domain/codes';
import { settle } from '../../../shared/infrastructure/interrupt';
import type { Config } from '../../config/application/config';
import { extensionCleanupRules } from '../../extensions/application/contributions';
import { appRule,cleanupScript,controlRule,edgeRule,extensionRule,type Retention } from '../infrastructure/retention';
import { failureCode,historyRecord } from './history';
import { leavesNoRecord,recordLocked } from './history-aside';
import { controlOperations } from './operations';
import { fetchSnapshot,withReservation } from './snapshot';

export interface CleanedDirectory {dir: string; entries: number; bytes: number; inUse: number; problems: string[]}
const action = 'server cleanup';
const names = (lines: string[], kind: string) => lines.filter(line => line.startsWith(`${kind} `)).map(line => line.slice(kind.length + 1))
  .filter(name => /^[a-z][a-z0-9-]{0,47}$/.test(name));

// Asked on the VM, so a deleted App and a stopped database are cleaned too.
async function rulesFor(c: Config): Promise<Retention[]> {
  const lines = (await controlOperations.remote(c, `cd /opt/2server
for path in apps/*/releases; do if [ -d "$path" ]; then echo "app $(basename "$(dirname "$path")")"; fi; done
for path in extensions/*/current/extension.json; do if [ -f "$path" ]; then path=\${path#extensions/}; echo "extension \${path%%/*}"; fi; done`)).split('\n');
  return [controlRule, edgeRule, ...names(lines, 'app').map(appRule), ...names(lines, 'extension').map(name => extensionRule(name)), ...extensionCleanupRules(c)];
}

export async function cleanServer(ssh: Config['ssh'], apply: boolean): Promise<{server: string; directories: CleanedDirectory[]}> {
  const {config} = await fetchSnapshot({ssh} as Config, {verifyOwner: true});
  const c = {...config, ssh}, rules = await rulesFor(c);
  const clean = async () => (await controlOperations.remote(c, cleanupScript(rules, apply))).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as CleanedDirectory);
  if (!apply) return {server: c.name, directories: await clean()};
  const write = (token: string, code?: string) => recordLocked(c, token, historyRecord({action, resource: 'server', ok: !code, ...(code ? {code} : {})}));
  // Files nothing uses, so running it again finishes the work of a run cut short.
  return withReservation(c, action, () => 'Run 2srv server cleanup again', (token, held) => settle(async () => {
    try {
      const directories = await clean();
      const failed = directories.flatMap(d => d.problems.map(problem => `${d.dir}: ${problem}`));
      if (failed.length) throw coded('E_PARTIAL', `Not everything could be cleaned; the rest was. ${failed.join('; ')}`, {hint: '2srv server cleanup'});
      await write(token);
      return {server: c.name, directories};
    } catch (error) {
      if (!leavesNoRecord(error)) await write(token, failureCode(error));
      throw error;
    } finally { held.saved(); }
  }), write);
}
