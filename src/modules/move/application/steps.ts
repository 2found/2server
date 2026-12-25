import type { MoveStep } from '../domain/journal';
import type { MoveRun } from './context';
import { dns,freeze,start } from './cutover';
import { open,verify } from './open';
import { copy,images,prepare,sync } from './transfer-steps';

// Each returns its progress line and is safe to run again after a crash anywhere inside it.
export const stepRunners: Record<MoveStep, (m: MoveRun) => Promise<string>> = {prepare, copy, images, freeze, sync, start, dns, open, verify};
