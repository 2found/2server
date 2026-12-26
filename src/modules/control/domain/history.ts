// One record per change of a server, as `deployments/<uuid>.json` in its control
// state. The files began as file deploys only, so an older record has no
// `action` and no `by`. A record never holds a secret value.
export interface Actor {user: string; host: string; agent?: string}
export interface HistoryFields {action: string; resource: string; ok: boolean; code?: string; [field: string]: unknown}
export type HistoryRecord = HistoryFields & {appliedAt: string; by: Actor};

// Self-declared: whoever runs the CLI can say anything here.
export function agentName(env: Record<string, string | undefined>): string | undefined {
  const own = env.TWO_SERVER_ACTOR;
  if (own && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(own)) return own;
  if (env.CLAUDECODE === '1') return 'claude-code';
  if (env.GITHUB_ACTIONS === 'true') return 'github-actions';
  return undefined;
}

// The two columns of a command label such as `deploy App/api` or `secret set`.
export function historyTarget(rest: string[], label: string): {action: string; resource: string} {
  const named = /^(.+) ((?:App|Domain|Extension|Service|Zone|SootSource|Pod|node)\/[a-z0-9_-]+)$/.exec(label);
  if (named) return {action: named[1]!, resource: named[2]!};
  // `app NAME COMMAND` of a template.
  if (rest[0] === 'app-action') {
    const [, app, ...words] = label.split(' ');
    return {action: ['app', ...words].join(' '), resource: `App/${app}`};
  }
  const app = rest.includes('--app') ? rest[rest.indexOf('--app') + 1] : undefined;
  return {action: label, resource: app && /^[a-z][a-z0-9-]{0,47}$/.test(app) ? `App/${app}` : 'server'};
}

const folder = 'deployments/';
const maxRecords = 50, maxBytes = 2 * 1024 * 1024, maxRecordBytes = 256 * 1024;
const size = (text: string) => new TextEncoder().encode(text).length;
function parse(text: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}
function newestFirst(state: Record<string, string>): {path: string; record?: Record<string, any>; time: number}[] {
  return Object.keys(state).filter(path => path.startsWith(folder)).map(path => {
    const record = parse(state[path]!);
    return {path, record, time: Date.parse(record?.appliedAt) || 0};
  }).sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));
}

// The oldest go first: beyond 50 records, or when together they pass 2 MiB. The
// whole snapshot has to stay below its own limit.
export function trimHistory(state: Record<string, string>): void {
  let kept = 0, bytes = 0, full = false;
  for (const {path} of newestFirst(state)) {
    const length = size(state[path]!);
    full ||= kept > 0 && (kept === maxRecords || bytes + length > maxBytes);
    if (full) delete state[path];
    else { kept++; bytes += length; }
  }
}

// A record that may be written twice names its `id`, so the second replaces the first.
export function withRecord(state: Record<string, string>, record: HistoryRecord, id: string = crypto.randomUUID()): Record<string, string> {
  let text = JSON.stringify(record);
  // A state file has a size limit; a record that passed it would fail the save.
  if (size(text) > maxRecordBytes) {
    const {appliedConfig: _, document, ...rest} = record as Record<string, any>;
    text = JSON.stringify({...rest, ...(document ? {document: {kind: document.kind, metadata: document.metadata}} : {})});
  }
  return {...state, [`${folder}${id}.json`]: text};
}
export type HistoryEntryFile = [id: string, record: HistoryRecord];
export const withRecords = (state: Record<string, string>, entries: HistoryEntryFile[]): Record<string, string> =>
  entries.reduce((next, [id, record]) => withRecord(next, record, id), state);

export interface HistoryEntry {
  time: string | null; action: string | null; resource: string | null;
  ok: boolean; code?: string; by: Actor | null; image: string | null;
}
// Any machine with access wrote these files: only short, printable strings leave.
const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 512) || undefined : undefined;

// Newest first, and only the fields that are safe to show.
export function historyEntries(state: Record<string, string>): HistoryEntry[] {
  return newestFirst(state).flatMap(({record}) => {
    if (!record) return [];
    const by = record.by && text(record.by.user) && text(record.by.host)
      ? {user: text(record.by.user)!, host: text(record.by.host)!, ...(text(record.by.agent) ? {agent: text(record.by.agent)!} : {})}
      : null;
    // A file deploy of an older CLI names its resource in the document only.
    const {kind, template, metadata} = record.document ?? {};
    const named = text(metadata?.name) && text(kind) ? `${kind === 'Extension' && template ? 'App' : text(kind)}/${text(metadata.name)}` : undefined;
    const ok = record.ok !== false;
    return [{
      time: text(record.appliedAt) ?? null, action: text(record.action) ?? null, resource: text(record.resource) ?? named ?? null,
      ok, ...(text(record.code) ? {code: text(record.code)!} : {}), by,
      // What runs after a success; after a failure, what was asked for.
      image: text(ok ? record.resolvedImage : record.requestedImage) ?? null,
    }];
  });
}
