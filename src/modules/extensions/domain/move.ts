// What a master move carries for one App, template App or service.
// Scripts run as root under `set -Eeuo pipefail` and must be safe to run twice.
export interface MoveUnit {
  name: string;
  kind: 'app' | 'template' | 'service';
  // before-open: waits for clients and does nothing alone. Everything else is after-open.
  start: 'before-open' | 'after-open';
  paths: string[];
  volumes: string[];
  timers: string[];
  images: {ref: string; local: boolean}[];
  scripts: {
    settle?: string;
    stop: string;
    resume: string;
    start: string;
    open?: string;
    facts?: string;
    verify: string;
  };
}
export interface MoveBlocker { code: string; subject: string; reason: string; fix: string }
// `checked`: what templates checked on the new VM and found in order.
export interface MoveInventory { units: MoveUnit[]; blockers: MoveBlocker[]; notes: string[]; checked?: string[] }
