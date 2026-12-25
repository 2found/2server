import { CliError } from '../../../shared/domain/errors';
import { resolveOrigin } from '../../domains/infrastructure/origin';
import { verifyPublic } from '../../domains/infrastructure/verify';
import type { DnsPlan,MaintenanceOptions,MaintenanceState } from '../../domains/domain/switch';
import type { MoveInventory } from '../../extensions/domain/move';
import type { Config } from '../../config/application/config';
import { ensureLinkHost,removeLink,setLinkPeers,waitForHandshake } from '../../cluster/infrastructure/link';
import { acquire,fetchRevision,fetchSnapshot,release,storeSnapshot } from '../../control/application/snapshot';
import { saveConnection } from '../../control/infrastructure/files';
import { extensionAuth } from '../../extensions/application/deploy';
import { setup } from '../../server/application/setup';
import * as fence from '../infrastructure/fence';
import * as host from '../infrastructure/host';
import * as transfer from '../infrastructure/transfer';

// Built by sibling tickets of this phase; the phase check replaces these five lines with imports.
const unwired = (name: string) => async (): Promise<never> => { throw new CliError('E_FAILED', `${name} is not wired in this build`); };
const siblings: {
  moveInventory(from: Config, to: Config, leaveBehind: string[]): Promise<MoveInventory>;
  planOriginSwitch(c: Config, from: string, to: string): Promise<DnsPlan>;
  applyOriginSwitch(c: Config, plan: DnsPlan): Promise<void>;
  revertOriginSwitch(c: Config, plan: DnsPlan): Promise<void>;
  waitForMarker(c: Config, hosts: string[], marker: string, seconds?: number): Promise<void>;
  setMaintenance(c: Config, options: MaintenanceOptions): Promise<MaintenanceState>;
  clearMaintenance(c: Config, domains?: string[]): Promise<MaintenanceState>;
} = {
  moveInventory: unwired('moveInventory'), planOriginSwitch: unwired('planOriginSwitch'), applyOriginSwitch: unwired('applyOriginSwitch'),
  revertOriginSwitch: unwired('revertOriginSwitch'), waitForMarker: unwired('waitForMarker'),
  setMaintenance: unwired('setMaintenance'), clearMaintenance: unwired('clearMaintenance'),
};

// Every outside effect of a move, so tests can replace each one.
export const moveOperations = {
  ...siblings, ...host, ...transfer, ...fence,
  acquire, release, fetchSnapshot, fetchRevision, storeSnapshot, saveConnection,
  setup, resolveOrigin, verifyPublic, extensionAuth,
  ensureLinkHost, setLinkPeers, waitForHandshake, removeLink,
  now: () => new Date().toISOString(),
};
