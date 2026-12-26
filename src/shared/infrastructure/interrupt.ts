// What SIGINT, SIGTERM and SIGHUP do to the running command. Its own flow stops
// at its next external step and never returns, so no retry, restore or release
// of it runs. Only shielded work and the handler here go on.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { coded } from '../domain/codes';
import { CliError,reasonOf } from '../domain/errors';

// A temporary directory with this file is the only copy of a state that was not saved.
export const recoveryFile = 'recovery-snapshot.json';
export const interruptLimits = {releaseMs: 15_000, recordMs: 20_000, childMs: 5_000, repeatMs: 2_000};
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const unsure = 'Check what the server runs before running this again';

// What a signal has to know about work that holds a server lock.
export interface Guard {
  release?: () => Promise<void>;       // gives the locks back; one never taken is no error
  done?: () => boolean;                // finished and saved: release even after a change
  next?: () => string;                 // what to run when something is left behind
  abandon?: () => string | undefined;  // second signal: a last synchronous save, and what to say
  // Writes the history of work that did not finish, before its locks are given back.
  record?: (code: 'E_INTERRUPTED' | 'E_PARTIAL') => Promise<void>;
}
interface Child {pid: number; exited: Promise<number>; kill(signal?: NodeJS.Signals): void}
interface Tracked {proc: Child; program: string; group: boolean; shielded: boolean}

let command = {mutating: false, classified: false, changing: false, signal: undefined as string | undefined, at: 0};
const shield = new AsyncLocalStorage<boolean>();
interface Limit {own: Set<Tracked>; over: boolean; outer?: Limit}
const limit = new AsyncLocalStorage<Limit>();
const temps = new Set<string>(), children = new Set<Tracked>(), guards = new Set<Guard>();
const pending = new Set<{done: Promise<unknown>; within?: number}>();

export const interrupted = () => !!command.signal;
export const stopped = () => !!command.signal && !shield.getStore();
export const halted = () => new Promise<never>(() => {});

// This command says when it starts changing things; until then it has not.
// One that never says so counts as changing from the start when it has --apply.
export function tracked(): void { command.classified = true; }
export async function markChanging(): Promise<void> {
  if (stopped()) await halted();
  command.classified = command.changing = true;
}
const changed = () => command.changing || (command.mutating && !command.classified);

export function guard(entry: Guard): () => void {
  guards.add(entry);
  return () => { guards.delete(entry); };
}
export function trackTemp(dir: string): void { temps.add(dir); }
export function untrackTemp(dir: string): void { temps.delete(dir); }
export function trackChild<T extends Child>(proc: T, program = '', group = false): T {
  const entry = {proc, program, group, shielded: !!shield.getStore()};
  children.add(entry);
  for (let scope = limit.getStore(); scope; scope = scope.outer) {
    scope.own.add(entry);
    if (scope.over) send(entry, 'SIGKILL');
  }
  void proc.exited.finally(() => children.delete(entry));
  return proc;
}

// Work a signal must not cut short, such as taking a lock or saving the state:
// it runs to its answer (the handler waits `within` ms, else for as long as it
// takes), then the flow that asked stops.
export async function settle<T>(work: () => Promise<T>, within?: number): Promise<T> {
  if (stopped()) return halted();
  const result = shield.run(true, async () => work());
  const entry = {done: result.then(() => undefined, (error: unknown) => error), within};
  pending.add(entry);
  try { return await result; }
  finally {
    pending.delete(entry);
    if (stopped()) await halted();
  }
}

function send({proc, group}: Tracked, signal: NodeJS.Signals): void {
  // The group takes gcloud's own ssh and tunnel with it.
  if (group) try { process.kill(-proc.pid, signal); return; } catch { /* no group of its own */ }
  try { proc.kill(signal); } catch { /* already gone */ }
}
function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000}s`)), ms);
  })]).finally(() => clearTimeout(timer));
}
// Work that may be given up: after `ms` its children are killed, also those it
// starts later, so a hanging SSH holds neither the command nor the process.
export async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const scope: Limit = {own: new Set(), over: false, outer: limit.getStore()};
  const done = limit.run(scope, async () => work());
  try { return await bounded(done, ms); }
  catch (error) {
    scope.over = true;
    for (const child of scope.own) send(child, 'SIGKILL');
    throw error;
  }
}
// The children of shielded work are being waited for, not stopped.
async function stopChildren(): Promise<void> {
  await Promise.all([...children].filter(child => !child.shielded).map(async child => {
    // Terraform writes its state before it leaves: it is asked once and waited for.
    if (child.program === 'terraform') { send(child, 'SIGINT'); await child.proc.exited; return; }
    send(child, 'SIGTERM');
    await bounded(child.proc.exited, interruptLimits.childMs).catch(() => send(child, 'SIGKILL'));
  }));
}
function removeTemps(): void {
  for (const dir of temps) {
    if (existsSync(join(dir, recoveryFile))) continue;
    try { rmSync(dir, {recursive: true, force: true}); } catch { /* the next run's sweep */ }
  }
}

async function end(signal: string): Promise<CliError> {
  const saving = [...pending];
  const stopping = stopChildren();
  const failures = await Promise.all(saving.map(s => s.within ? bounded(s.done, s.within).catch(() => undefined) : s.done));
  await stopping;
  const began = changed();
  let kept = false, released = false, unreleased: string | undefined, next: string | undefined;
  const lost = failures.some(f => f instanceof CliError && f.code === 'E_STATE_SAVE');
  for (const entry of guards) {
    // A state that could not be saved takes no record either.
    if (entry.record && !lost && !entry.done?.()) await shield.run(true, () =>
      within(interruptLimits.recordMs, () => entry.record!(began ? 'E_PARTIAL' : 'E_INTERRUPTED'))).catch(() => {});
    if (!entry.release || (began && !entry.done?.())) {
      kept ||= !!entry.release;
      next ??= entry.next?.();
      continue;
    }
    try { await bounded(shield.run(true, entry.release), interruptLimits.releaseMs); released = true; }
    catch (error) { unreleased = reasonOf(error).split('\n')[0]; next ??= entry.next?.(); }
  }
  removeTemps();
  // A write the stopped flow had under way can land after the removal above.
  process.once('exit', () => { for (const child of children) send(child, 'SIGTERM'); removeTemps(); });

  const by = `Interrupted by ${signal}`;
  const unsaved = failures.find((f): f is CliError => f instanceof CliError && f.code === 'E_STATE_SAVE');
  if (unsaved) return coded('E_STATE_SAVE', `${by}. ${unsaved.message}`, {hint: next});
  const partial = (message: string, hint = next ?? unsure) => coded('E_PARTIAL', `${by} ${message}`, {hint});
  if (unreleased) return partial(`${began ? 'after the server state was saved' : 'before any change'}, but the release of the server lock failed: ${unreleased}`);
  if (!began) return coded('E_INTERRUPTED', `${by}; nothing was changed`, {retryable: true});
  if (kept) return partial('after changes began; the server lock is kept, and a script already started on the server may still be running');
  if (released) return partial('while finishing; the server state was saved and the lock released', unsure);
  return partial('; this run may have changed something');
}

function force(): never {
  for (const child of children) send(child, 'SIGKILL');
  const notes = [...guards].flatMap(entry => { try { return entry.abandon?.() ?? []; } catch { return []; } });
  removeTemps();
  try { process.stderr.write(['Interrupted again; stopped at once. Check 2srv server lock.', ...notes].join('\n') + '\n'); }
  catch { /* the terminal is gone */ }
  process.exit(changed() ? 5 : 1);
}

// Installed once by the entry point. `ended` rejects with what the command then
// reports; it never settles without a signal.
export function onSignals(mutating: boolean): {ended: Promise<never>; off: () => void} {
  command = {mutating, classified: false, changing: false, signal: undefined, at: 0};
  let reject!: (error: unknown) => void;
  const ended = new Promise<never>((_, fail) => { reject = fail; });
  const listeners = signals.map(signal => [signal, () => {
    // A terminal's Ctrl-C arrives twice: from the terminal and through the launcher.
    if (command.signal) { if (Date.now() - command.at > interruptLimits.repeatMs) force(); return; }
    command.signal = signal;
    command.at = Date.now();
    void end(signal).then(reject, reject);
  }] as const);
  for (const [signal, listener] of listeners) process.on(signal, listener);
  return {ended, off: () => { for (const [signal, listener] of listeners) process.off(signal, listener); }};
}
