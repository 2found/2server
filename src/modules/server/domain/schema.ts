import { z } from "zod";
import { iapSchema,name,path } from "../../../shared/domain/schema";
export const diskSchema = z
  .object({
    name,
    provider: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("gcp"),
          project: name,
          zone: z.string().regex(/^[a-z0-9-]+$/),
          disk: name,
        })
        .strict(),
      z
        .object({
          kind: z.literal("aws"),
          region: z.string().regex(/^[a-z]+-[a-z]+-[0-9]+$/),
          volumeId: z.string().regex(/^vol-[a-f0-9]+$/),
          instanceId: z.string().regex(/^i-[a-f0-9]+$/),
        })
        .strict(),
    ]),
    // Existing mounted filesystems only. Provisioning new disks is Terraform's job.
    device: path.refine((v) => v.startsWith("/dev/")),
    mountPath: path.refine(
      (v) => v !== "/" && v !== "/opt/2server" && !v.endsWith("/"),
    ),
  })
  .strict();
const overSsh = z
  .object({
    kind: z.literal("ssh"),
    host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/),
    user: z.string().regex(/^[a-z_][a-z0-9_-]*$/),
    port: z.number().int().min(1).max(65535).default(22),
    identityFile: z.string().optional(),
  })
  .strict();
const overGcp = z
  .object({
    kind: z.literal("gcp"),
    instance: name,
    project: name,
    zone: z.string().regex(/^[a-z0-9-]+$/),
    iap: z.boolean().default(true),
  })
  .strict();
export const sshSchema = z.discriminatedUnion("kind", [overSsh, overGcp]);
// A connection file may also say that its key only reads, and that such a key
// comes in through IAP; a server file may not. An older CLI refuses either field.
const readable = overSsh.extend({access: z.literal("read").optional(), iap: iapSchema.optional()})
  .refine(v => !v.iap || v.access === "read", {path: ["iap"], message: "only a read key (access: read) has iap; an operator uses kind: gcp"});
export const connectionSchema = z.discriminatedUnion("kind", [readable, overGcp]);

export const supportedSystems = ['debian-12', 'debian-13', 'ubuntu-22.04', 'ubuntu-24.04'];
// Two targets that are one machine, whoever logs in.
export function sameMachine(a: z.infer<typeof sshSchema>, b: z.infer<typeof sshSchema>): boolean {
  if (a.kind === 'ssh') return b.kind === 'ssh' && a.host === b.host && a.port === b.port;
  return b.kind === 'gcp' && a.instance === b.instance && a.project === b.project && a.zone === b.zone;
}
