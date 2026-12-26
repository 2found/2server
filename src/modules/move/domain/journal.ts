import { z } from 'zod';
import type { Config } from '../../config/application/config';
import type { DnsPlan } from '../../domains/domain/switch';
import { diskSchema,sshSchema } from '../../server/domain/schema';

export const moveSteps = ['prepare','copy','images','freeze','sync','start','dns','open','verify'] as const;
export type MoveStep = (typeof moveSteps)[number];
const time = z.string().datetime({offset: true});

// The move's memory, on the old master. It never holds a secret or a script.
// Optional fields are absent until the step that knows them has run.
export const journalSchema = z.object({
  version: z.literal(1), id: z.string().uuid(), server: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/), startedAt: time,
  to: z.object({
    ssh: sshSchema, originIp: z.string().optional(),
    vm: z.custom<NonNullable<Config['vm']>>(v => !!v && typeof v === 'object').optional(),
    disks: z.array(diskSchema),
  }).strict(),
  done: z.partialRecord(z.enum(moveSteps), time),
  originalRevision: z.string().uuid().optional(), lockToken: z.string().uuid().optional(),
  lastPassStartedAt: time.optional(), // the old VM's clock: compared with ctime there
  frozenAt: time.optional(), openedAt: time.optional(), closedAt: time.optional(),
  // Set before a rollback changes anything; from then on the move cannot continue.
  rollingBackAt: time.optional(),
  dns: z.custom<DnsPlan>(v => !!v && typeof v === 'object').optional(), leaveBehind: z.array(z.string()),
  endpoint: z.string().optional(),
  // Public keys only. `failed` keeps what adding one by hand needs. `revoked`: moved
  // keys that the new VM no longer had when a rollback began.
  readKeys: z.object({installed: z.array(z.string()), failed: z.array(z.object({name: z.string(), reason: z.string(), key: z.string()}).strict()), revoked: z.array(z.string()).optional()}).strict().optional(),
  facts: z.record(z.string(), z.string()).optional(), // unit name → facts printed by the old VM
  failed: z.object({step: z.enum(moveSteps), at: time, code: z.string(), message: z.string()}).strict().optional(),
  measured: z.object({
    bytes: z.number(), bytesPerSecond: z.number().optional(), lastPassBytes: z.number().optional(), passes: z.number().optional(),
    expectedSeconds: z.number().optional(), downtimeSeconds: z.number().optional(),
  }).strict(),
}).strict();
export type MoveJournal = z.infer<typeof journalSchema>;

// On the new master: where the old one is, so status, rollback and finish work
// from a connection that already points at the new VM.
export const originSchema = z.object({version: z.literal(1), id: z.string().uuid(), from: sshSchema}).strict();
export type MoveOrigin = z.infer<typeof originSchema>;

export const isOpenJournal = (j?: MoveJournal): j is MoveJournal => !!j && !j.closedAt;
