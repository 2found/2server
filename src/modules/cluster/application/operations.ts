// Every effect of the node commands, so a test replaces them in one place.
import { remote } from '../../../shared/infrastructure/process';
import { acquire,commitSnapshot,fetchSnapshot,release } from '../../control/application/snapshot';
import { resolveOrigin } from '../../domains/infrastructure/origin';
import { setupHost } from '../../server/application/setup';
import { ensureLinkHost,linkStatus,removeLink,setLinkPeers,waitForHandshake } from '../infrastructure/link';
import { placedApps,relocateReplicas } from '../../apps/application/placed';

export const clusterOperations = {
  remote, setupHost, ensureLinkHost, setLinkPeers, waitForHandshake, linkStatus, removeLink,
  acquire, release, fetchSnapshot, commitSnapshot, resolveOrigin, placedApps, relocateReplicas,
};
