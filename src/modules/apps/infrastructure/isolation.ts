// The rollout steps of an isolated App (`isolated: true`): its own Docker network
// and the records scripts/app-networks.py reads. `$root` is the App directory.
import { networksProgram,reattachNetworks } from '../../../shared/infrastructure/app-networks';
import { quote } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import type { App } from '../domain/schema';

export const appNetwork = (c: Config, a: Pick<App, 'name' | 'isolated'>) =>
  a.isolated ? `two-${c.name}-${a.name}-net` : c.edge.network;
// Records what the candidate connects to and makes it so, before any of its
// containers joins: a link that cannot be made fails the step. `color` is a shell word.
export function linkScript(a: Pick<App, 'name'>, record: string, color: string): string {
  return `printf '%s' ${quote(record)} > "$root/"${color}.net.json
printf '%s\\n' ${color} > "$root/pending"
python3 ${networksProgram} --app ${a.name}`;
}
// Once the records name what serves, and after a drain.
export const settleScript = `rm -f "$root/pending"\n${reattachNetworks}`;
// A candidate that failed: nothing keeps its links.
export const unlinkScript = (color: string) => `rm -f "$root/pending" "$root/"${color}.net.json\n${reattachNetworks}`;
// Stops a replaced generation, then detaches what only it was connected to.
export const stopAndSettle = (stop: string, isolated: boolean | undefined) => isolated ? `${stop} && {\n${reattachNetworks}\n}` : stop;
