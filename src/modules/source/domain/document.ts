import { z } from "zod";
import { webhookSchema } from "../../../shared/domain/schema";
import { imageReference } from "../../apps/domain/image";
import { appSchema } from "../../apps/domain/schema";
import { domainSchema } from "../../domains/domain/schema";
import { configFileSourceSchema,uniqueMountPaths } from "../../extensions/domain/config-files";
import { exposeSchema,serviceSchema } from "../../extensions/domain/service";
import { zoneSchema } from '../../zones/domain/schema';
const metadata = z.object({name:z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)}).strict();
const base = {apiVersion:z.literal('2server.app/v1'),metadata,requires:z.array(z.object({kind:z.enum(['App','Extension']),name:metadata.shape.name}).strict()).default([])};
// Rebuild shape to preserve defaults and strict validation while accepting tags.
const spec = z.object({...appSchema.shape,name:z.never().optional(),image:imageReference}).strict();
export const documentSchema = z.discriminatedUnion('kind',[
 z.object({...base,kind:z.literal('App'),spec, runtimeFile:z.string().min(1).optional(),domains:z.array(domainSchema).default([])}).strict(),
 z.object({...base,kind:z.literal('Extension'),template:metadata.shape.name.optional(),domains:z.array(domainSchema).default([]),spec:z.record(z.string(),z.unknown()),expose:exposeSchema.optional(),webhooks:z.array(webhookSchema).default([]),
  configFiles:z.array(configFileSourceSchema).max(8).refine(uniqueMountPaths,'Config file mount paths must be unique').optional(),secrets:z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/),z.object({provider:z.literal('vm'),key:z.string().regex(/^[A-Z_][A-Z0-9_]*$/)}).strict()).default({})}).strict(),
 z.object({...base,kind:z.literal('Service'),spec:serviceSchema.refine(s=>!s.expose,{path:['expose'],message:'Put expose beside spec, not inside it'}),expose:exposeSchema.optional()}).strict(),
 z.object({...base,kind:z.literal('Domain'),spec:z.record(z.string(),z.unknown())}).strict(),
 z.object({...base,kind:z.literal('Zone'),spec:zoneSchema}).strict(),
 // One repository's slice of an installed Soot runtime App. metadata.name is
 // the source id unless spec.source overrides it (ids may start with a digit).
 z.object({...base,kind:z.literal('SootSource'),spec:z.object({runtime:metadata.shape.name,bundle:z.string().min(1).max(1024),
  source:z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional()}).strict()}).strict(),
]);
export type Document = z.infer<typeof documentSchema>;
