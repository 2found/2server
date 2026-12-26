// Hooks with a time limit of their own. Bun 1.3.0, the oldest supported version,
// has no timeout argument for them, so the default applies while they register.
import { afterAll, beforeAll, setDefaultTimeout } from 'bun:test';

const testLimit = 20_000;     // of a test without its own limit, as in package.json

function within(register: typeof beforeAll, work: () => unknown, milliseconds: number): void {
  setDefaultTimeout(milliseconds);
  register(async () => { await work(); });
  setDefaultTimeout(testLimit);
}
export const beforeAllWithin = (work: () => unknown, milliseconds: number): void => within(beforeAll, work, milliseconds);
export const afterAllWithin = (work: () => unknown, milliseconds: number): void => within(afterAll, work, milliseconds);
