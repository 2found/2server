export interface DnsChange { domain: string; zone: string; zoneId: string; host: string; recordId: string; from: string; to: string }
export interface DnsPlan { changes: DnsChange[]; kept: string[]; blockers: {host: string; reason: string}[] }
export interface MaintenanceOptions { domains: string[] | 'all'; retryAfterSeconds: number; page?: string; marker?: string }
export interface MaintenanceState { on: boolean; domains: string[]; since?: string; retryAfterSeconds?: number }
