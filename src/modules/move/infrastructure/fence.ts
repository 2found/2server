import { z } from 'zod';
import { CliError } from '../../../shared/domain/errors';
import { name as serverName } from '../../../shared/domain/schema';
import type { Config } from '../../config/application/config';
import { tombstoneSchema,type Tombstone } from '../../control/application/snapshot';
import type { Tree,UncopiedData } from '../domain/host';
import * as programs from './fence-programs';
import { checkTrees,python } from './script';

const uuid = z.string().uuid();
function checkKeep(keep: string[]) {
  if (keep.some(k => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(k))) throw new CliError('E_FAILED', 'Invalid container name to keep');
  return keep;
}

// Stops what still runs except `keep` and the edge, remembers and clears every restart policy (the edge's too),
// then points control/current at the tombstone and sets the owner to NAME:moved. Safe to repeat.
export async function fence(old: Config, tombstone: Tombstone, keep: string[]): Promise<void> {
  const parsed = tombstoneSchema.parse(tombstone);
  await python(old, programs.fence, {name: parsed.config.name, tombstone: parsed, keep: checkKeep(keep)});
}
// The way back: the original revision, the owner and the remembered restart policies. Starts only the edge.
export async function unfence(old: Config, name: string, originalRevision: string): Promise<void> {
  await python(old, programs.unfence, {name: serverName.parse(name), revision: uuid.parse(originalRevision)});
}
// Rewrites the tombstone in place, for `open` and its time.
export async function updateTombstone(old: Config, tombstone: Tombstone): Promise<void> {
  await python(old, programs.updateTombstone, {tombstone: tombstoneSchema.parse(tombstone)});
}
// Under the control mutex: 'open' when control/current is live, else drops the move's lock so no late publish can pass.
export async function closeDoor(to: Config, token?: string): Promise<'open' | 'closed'> {
  return python<'open' | 'closed'>(to, programs.closeDoor, {token: token === undefined ? null : uuid.parse(token)});
}
// After a confirmed discard: the new VM stops being a master. Its files stay.
export async function withdrawControl(to: Config): Promise<void> {
  await python(to, programs.withdrawControl);
}
// Removes every container except the edge's; named volumes stay.
export async function removeContainers(to: Config): Promise<void> {
  // A copy a killed run left behind must not write into what is being removed.
  await python(to, `subprocess.run(['systemctl', 'stop', 'two-move-copy.service'], capture_output=True)
${programs.removeContainers}`, {edge: to.edge?.container ?? null});
}
// A finished old VM becomes an empty target again: tombstone away, owner back to NAME.
export async function resetFinished(to: Config, name: string): Promise<void> {
  await python(to, programs.resetFinished, {name: serverName.parse(name)});
}
// What the old VM holds of the server that `copied` does not cover and no earlier wipe was told to delete.
export async function uncopied(old: Config, name: string, copied: Tree[], keep: string[]): Promise<UncopiedData> {
  return python<UncopiedData>(old, programs.listUncopied, {name: serverName.parse(name), trees: checkTrees(copied), keep: checkKeep(keep), edge: old.edge?.container ?? null});
}
export interface WipeScope {
  trees: Tree[];      // what the units own, emptied
  copied: Tree[];     // everything the move copied
  keep: string[];     // containers that stay
  discard: string[];  // uncopied items the operator named
}
// Empties the old VM: containers except `keep`, volumes, trees, releases, keys, logins, revisions. Never a mount point.
// Refuses while data that was not copied is not named in `discard`. A container started after the fence is left alone,
// with its volumes.
export async function wipe(old: Config, name: string, o: WipeScope): Promise<void> {
  await python(old, programs.wipe, {name: serverName.parse(name), trees: checkTrees(o.trees), copied: checkTrees(o.copied), keep: checkKeep(o.keep), discard: o.discard});
}
