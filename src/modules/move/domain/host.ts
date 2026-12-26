import type { MoveJournal,MoveOrigin } from './journal';

// A directory to copy: an absolute path, or a named Docker volume.
export interface Tree { kind: 'path' | 'volume'; name: string }
export const treeKey = (t: Tree) => `${t.kind}:${t.name}`;

export interface HostState {
  root: boolean;                 // `sudo -n` gives uid 0
  os: string; osName: string;    // 'debian-13', 'Debian 13'
  arch: string;
  owner?: string;                // edge/owner, NAME or NAME:moved
  // live: this VM accepts commands. For the new VM of a move that means "open".
  control: 'none' | 'live' | 'tombstone';
  revision?: string;             // what control/current points at
  currentSince?: string;         // when that link was made
  movedId?: string;              // the tombstone's move id
  journal?: MoveJournal;
  origin?: MoveOrigin;
  containers: string[];          // every container except the edge's
  worker?: boolean;              // it is a worker node of a server
  readKeys?: string[];           // read-only keys on it (`server access`)
  edge?: 'running' | 'stopped';  // absent: this VM has no edge container
}
// Data of the server on the old VM that no copied tree covers.
export interface Uncopied { item: string; bytes: number; what: string }
// `left` dies in the wipe and must be named; `stays` belongs to containers left behind.
export interface UncopiedData { left: Uncopied[]; stays: Uncopied[] }
export interface TreeUse { key: string; exists: boolean; bytes: number; filesystem: string; freeBytes: number }
export interface PassResult {
  startedAt: string;             // old VM's clock, before the first file was read
  bytes: number; seconds: number;
  checked: number;               // files compared by checksum
  fixed: number;                 // of those, how many differed and were copied again
}
// The read-only copy server on the old VM. `password` is new for every start.
export interface CopySource { address: string; password: string; trees: Tree[] }
export interface UnitLoss { unit: string; files: number; bytes: number }
export interface Lease { alive(): boolean; end(): Promise<void> }
