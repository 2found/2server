// Every effect of the node commands, so a test replaces them in one place.
import { remote } from '../../../shared/infrastructure/process';
import { appendHistory } from '../../control/application/history';
import type { HistoryRecord } from '../../control/domain/history';
import type { Config } from '../../config/application/config';
import { acquire,commitSnapshot,fetchSnapshot,release } from '../../control/application/snapshot';
import { resolveOrigin } from '../../domains/infrastructure/origin';
import { setupHost } from '../../server/application/setup';
import { ensureLinkHost,linkStatus,removeLink,setLinkPeers,waitForHandshake } from '../infrastructure/link';
import { appRecords,placedApps,relocateReplicas } from '../../apps/application/placed';

export const clusterOperations = {
  remote, setupHost, ensureLinkHost, setLinkPeers, waitForHandshake, linkStatus, removeLink,
  sleep: (ms: number) => Bun.sleep(ms),
  acquire, release, fetchSnapshot, commitSnapshot, resolveOrigin, placedApps, relocateReplicas, appRecords,
  // The record of a node change that failed before its save.
  appendHistory: (c: Config, token: string, record: HistoryRecord): Promise<void> => appendHistory(c, token, record, false, clusterOperations),
};
