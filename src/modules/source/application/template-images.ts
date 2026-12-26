// The images a template or Service file will run, pulled before the server
// reservation: under it, a pull that takes minutes keeps every other operation
// waiting.
import type { z } from 'zod';
import { imageReference } from '../../apps/domain/image';

export interface TemplateImages {
  // Written in the file as `spec.image` or `spec.images.*`: a tag among them is resolved.
  written: string[];
  // Filled in by the template; used as the VM holds them, as Compose would.
  defaults: string[];
}
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const references = (values: unknown[]) => values.filter((v): v is string => imageReference.safeParse(v).success);
const named = (spec: Record<string, unknown>) => references([spec.image, ...Object.values(record(spec.images))]);
// Operator-chosen keys live here; one called `image` names no image.
const operatorMaps = new Set(['env', 'secrets', 'bindings']);

export function templateImages(spec: unknown, schema: z.ZodType | undefined): TemplateImages {
  const written = named(record(spec));
  // An invalid spec is reported by the command itself, in its own words.
  const parsed = record(schema?.safeParse(spec).data);
  // A sidecar declares its image one level down.
  const nested = references(Object.entries(parsed).map(([key, value]) => operatorMaps.has(key) ? undefined : record(value).image));
  const defaults = [...new Set([...named(parsed), ...nested])].filter(ref => !written.includes(ref));
  return { written: [...new Set(written)], defaults };
}

type Resolve = (ref: string, pull?: 'absent') => Promise<string>;
// Returns the digest of every tag the file writes. Every pull has ended when
// this returns or throws.
export async function pullTemplateImages(images: TemplateImages, resolve: Resolve): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  const tags = images.written.filter(ref => !ref.includes('@sha256:'));
  const results = await Promise.allSettled([
    ...tags.map(async ref => { digests.set(ref, (await resolve(ref)).split('@')[1]!); }),
    ...[...images.written.filter(ref => !tags.includes(ref)), ...images.defaults].map(async ref => { await resolve(ref, 'absent'); }),
  ]);
  const failed = results.find(r => r.status === 'rejected');
  if (failed) throw failed.reason;
  return digests;
}
