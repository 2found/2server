import { z } from 'zod';
import { name } from '../../../shared/domain/schema';
import { sshSchema } from '../../server/domain/schema';

const ipv4 = z.string().regex(/^(\d{1,3}\.){3}\d{1,3}$/);
export const wireguardKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
export const nodeSchema = z.object({
  name: name.refine(v => v !== 'master', 'master is the main server'),
  ssh: sshSchema,
  address: ipv4, // on the cluster network
  endpoint: ipv4, // provider address the master dials
  publicKey: wireguardKey,
}).strict();
export const clusterSchema = z.object({
  cidr: z.string().regex(/^(\d{1,3}\.){3}0\/24$/),
  port: z.number().int().min(1024).max(65535),
  endpoint: ipv4, // master's provider address
  publicKey: wireguardKey, // master's public key
  nodes: z.array(nodeSchema).max(32),
}).strict().refine(c => new Set(c.nodes.map(n => n.name)).size === c.nodes.length
  && new Set(c.nodes.map(n => n.address)).size === c.nodes.length, 'Node names and addresses must be unique');
export type Cluster = z.infer<typeof clusterSchema>;
export type ClusterNode = z.infer<typeof nodeSchema>;
