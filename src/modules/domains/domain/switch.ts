export interface DnsChange { domain: string; zone: string; zoneId: string; host: string; recordId: string; from: string; to: string }
// `kept` says why each other record stays; `stale` names the hosts among them that
// still point at the old address afterwards.
export interface DnsPlan { changes: DnsChange[]; kept: string[]; stale?: string[]; blockers: {host: string; reason: string}[] }
export interface MaintenanceOptions { domains: string[] | 'all'; retryAfterSeconds: number; page?: string; marker?: string }
export interface MaintenanceState { on: boolean; domains: string[]; since?: string; retryAfterSeconds?: number }
