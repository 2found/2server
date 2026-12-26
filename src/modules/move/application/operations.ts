import { remote } from '../../../shared/infrastructure/process';
import { checkReadKeys,exportReadKeys,forgetReadKeys,installReadKeys,removeReadKeys } from '../../access/application/manage';
import { appRecords } from '../../apps/application/placed';
import { clearMaintenance,readMaintenance,setMaintenance } from '../../domains/application/maintenance';
import { applyOriginSwitch,planOriginSwitch,revertOriginSwitch,waitForMarker } from '../../domains/application/switch';
import { resolveOrigin } from '../../domains/infrastructure/origin';
import { verifyPublic } from '../../domains/infrastructure/verify';
import { ensureLinkHost,removeLink,setLinkPeers,waitForHandshake } from '../../cluster/infrastructure/link';
import { acquire,commitSnapshot,fetchRevision,fetchSnapshot,release,storeSnapshot } from '../../control/application/snapshot';
import { saveConnection } from '../../control/infrastructure/files';
import { extensionAuth } from '../../extensions/application/deploy';
import { setup } from '../../server/application/setup';
import * as fence from '../infrastructure/fence';
import * as host from '../infrastructure/host';
import { moveHistory } from '../infrastructure/history';
import * as transfer from '../infrastructure/transfer';
import { moveInventory } from './inventory';

// Every outside effect of a move, so tests can replace each one.
export const moveOperations = {
  ...host, ...transfer, ...fence,
  moveInventory, planOriginSwitch, applyOriginSwitch, revertOriginSwitch, waitForMarker, setMaintenance, clearMaintenance, readMaintenance,
  acquire, release, fetchSnapshot, fetchRevision, storeSnapshot, commitSnapshot, moveHistory, saveConnection,
  setup, resolveOrigin, verifyPublic, extensionAuth,
  ensureLinkHost, setLinkPeers, waitForHandshake, removeLink,
  workerScript: remote, appRecords,
  exportReadKeys, checkReadKeys, installReadKeys, forgetReadKeys, removeReadKeys,
  now: () => new Date().toISOString(),
};
