import { z } from "zod";
import { bindingsSchema,envKey,envValue,healthCheckSchema,name,path,secretsSchema } from "../../../shared/domain/schema";
import { placementSchema } from "./placement";
export const appSchema = z
  .object({
    name,
    kind: z.enum(["service", "worker"]).default("service"),
    image: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/:\-]+@sha256:[a-f0-9]{64}$/),
    replicas: z.number().int().min(0).max(32).default(1),
    placement: placementSchema.optional(),
    port: z.number().int().min(1).max(65535),
    healthPath: path.default("/healthz"),
    // The edge's active probe, which decides whether the serving upstream stays
    // in rotation. Defaults to `healthPath`, but when readiness checks a
    // dependency this must point at a cheap liveness route: ejecting the only
    // upstream turns that dependency's hiccup into an outage of every host
    // behind it.
    edgeHealthPath: path.optional(),
    stopTimeoutSeconds: z.number().int().min(10).max(600).default(60),
    drainSeconds: z.number().int().min(0).max(3600).default(70),
    memoryMb: z.number().int().min(32).max(131072),
    cpus: z.number().positive().max(128),
    env: z.record(envKey, envValue).default({}),
    secrets: secretsSchema,
    bindings: bindingsSchema,
    // Its own Docker network, shared only with the edge and the services it binds to.
    isolated: z.boolean().optional(),
    command: z.array(z.string().refine((v) => !v.includes("\0"))).optional(),
    progressDeadlineSeconds: z.number().int().min(30).max(3600).default(240),
    capabilities: z.array(z.enum(['NET_BIND_SERVICE'])).default([]),
    healthCheck: healthCheckSchema.optional(),
    labels: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.\/-]*$/).refine(v => !v.startsWith('io.2server.') && !v.startsWith('com.docker.compose.')), z.string().refine(v => !/[\r\n\0]/.test(v))).default({}),
    instanceEnv: z.record(envKey, z.string().refine(v => !/[\r\n\0]/.test(v) && !/\$\{(?!generation\})/.test(v))).default({}),
    volumeMounts: z.array(z.object({name, mountPath:path, readOnly:z.boolean().default(false)}).strict()).default([]),
    preDeploy: z.object({
      command: z.array(z.string().min(1).refine(v => !v.includes("\0"))).min(1).max(64),
      timeoutSeconds: z.number().int().min(1).max(3600).default(300),
      secrets: secretsSchema.optional(),
    }).strict().optional(),
    compose: z.object({
      generated: z.boolean().optional(),
      volumeBindings: z.record(name, z.object({blue:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/),green:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/)}).strict()).optional(),
      runtime: z.record(z.string(),z.unknown()).optional(),
      project: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      sourceFiles: z.array(path).min(1).max(5).optional(),
      services: z.object({blue: name, green: name}).strict(),
      containers: z.object({blue: name, green: name}).strict(),
      upstreamFile: path,
      upstreamName: z.string().regex(/^up_[a-z0-9_-]+$/),
      gateTimeoutSeconds: z.number().int().min(30).max(3600).default(240),
      migrationRequired: z.boolean().default(false),
    }).strict().optional(),
  })
  .strict()
  // `replicas` equal to the master's count is the form the VM records.
  .refine(a => !a.placement || a.replicas === 1 || a.replicas === (a.placement.master ?? 0), {path: ['replicas'], message: 'placement replaces replicas; remove replicas'})
  .refine(a => !a.compose || !a.placement, {path: ['placement'], message: 'placement does not apply to an adopted Compose App'})
  .refine(a => !a.isolated || !a.compose, {path: ['isolated'], message: 'isolated does not apply to an adopted Compose App; it stays on the networks of its Compose project'})
  .refine(a => !a.isolated || Object.keys(a.placement ?? {}).every(node => node === 'master'), {path: ['isolated'], message: 'isolated Apps run on the master only; remove the workers from placement'})
  .refine(a => !a.volumeMounts.length || Object.keys(a.placement ?? {}).every(node => node === 'master'), {path: ['volumeMounts'], message: 'volumeMounts stay on the master; remove them or place replicas on master only'})
  .refine(a => a.labels['cloud-metadata'] === undefined || ['allow','deny'].includes(a.labels['cloud-metadata']), 'cloud-metadata label must be allow or deny')
  .refine(a => Object.keys(a.instanceEnv).every(k => !(k in a.env) && !(k in a.secrets) && !(k in a.bindings)), 'instanceEnv keys must not overlap env, secrets or bindings')
  .refine(a => Object.keys(a.bindings).every(k => !(k in a.env) && !(k in a.secrets)), 'Binding keys must not overlap env or secrets')
  .refine(a => new Set(a.volumeMounts.map(v => v.name)).size === a.volumeMounts.length && new Set(a.volumeMounts.map(v => v.mountPath)).size === a.volumeMounts.length, 'Volume names and mount paths must be unique')
  .refine(a => !a.compose || (a.kind === "service" && a.replicas === 1 && a.compose.services.blue !== a.compose.services.green && a.compose.containers.blue !== a.compose.containers.green), "Adopted Compose apps require one replica and distinct blue/green service/container names")
  // Written only when used: an older CLI refuses the field rather than dropping it.
  .overwrite(a => { if (a.isolated === false) delete a.isolated; return a; });
export type App = z.infer<typeof appSchema>;
