// The messages of the read-only program: one JSON line each way.
import { z } from 'zod';

export const protocol = '2srv-read/1';
export const maxReadTail = 2000;

export type ReadRequest =
  | {v: 1; op: 'state'}
  | {v: 1; op: 'doctor'}
  | {v: 1; op: 'pods'; name?: string}
  | ({v: 1; op: 'logs'; tail: number; since?: string} & ({app: string} | {pod: string}));

export const answerSchema = z.union([
  z.object({ok: z.literal(true), data: z.unknown(), digest: z.string()}),
  z.object({ok: z.literal(false), error: z.object({code: z.string(), message: z.string()}), digest: z.string().optional()}),
]);

const text = z.string().nullable();
export const stateSchema = z.object({
  server: z.string(), revision: z.string(), config: z.record(z.string(), z.unknown()),
  history: z.array(z.object({
    time: text, action: text, resource: text, ok: z.boolean(), code: z.string().optional(), image: text,
    by: z.object({user: z.string(), host: z.string(), agent: z.string().optional()}).nullable(),
  })),
  lock: z.record(z.string(), z.unknown()),
});
export const podsSchema = z.object({rows: z.array(z.object({id: z.string(), name: z.string(), image: z.string(), status: z.string().nullable(), app: z.string().optional()}))});
export const logsSchema = z.object({output: z.string(), containers: z.array(z.string()), truncated: z.boolean().optional(), note: z.string().optional()});
