// What a move's failed runs, rollback and finish leave in the history of the
// server that serves afterwards.
import { describe,expect,test } from 'bun:test';
import { historyEntries } from '../src/modules/control/domain/history';
import { cli,faulted,journal,keep,log,move,restore,toFile,useMoveWorld,world,type Host } from './fixtures/move-world';

useMoveWorld();

const records = (host: Host) => historyEntries(host.snapshots[host.revision!]!.state)
  .map(e => `${e.action} ${e.ok ? 'ok' : e.code}`).reverse();

describe('move history', () => {
  test('a run that failed before the freeze is on the old VM at once, and travels with the move once', async () => {
    await cli('--to', toFile, '--copy-only', '--apply');
    // The image pull fails: nothing is frozen, the old VM still serves.
    const saved = keep();
    log.length = 0;
    await cli(...move());
    const index = log.filter(l => !l.includes(' ')).indexOf('copyPass');
    restore(saved);
    expect((await faulted({at: index, kill: false, after: false}, ...move())).exit).toBe(5);
    expect(records(world.old)).toEqual(['server move E_SSH_UNREACHABLE']);
    expect(world.old.lock).toBeUndefined();
    expect((await cli(...move())).exit).toBe(0);
    expect(records(world.new)).toEqual(['server move E_SSH_UNREACHABLE', 'server move ok']);
  });

  test('a failure while frozen leaves the old state as it was and reaches the new VM with the publish', async () => {
    world.factsDiffer = true;
    expect((await cli(...move())).exit).toBe(5);
    expect(world.old.control).toBe('tombstone');
    expect(world.old.moveHistory!.entries).toHaveLength(1);
    world.factsDiffer = false;
    expect((await cli(...move())).exit).toBe(0);
    expect(records(world.new)).toEqual(['server move E_FAILED', 'server move ok']);
    expect((await cli('finish', '--apply')).exit).toBe(0);
    expect(records(world.new)).toEqual(['server move E_FAILED', 'server move ok', 'server move finish ok']);
  });

  test('a rollback puts the failed run and itself on the old VM and releases it', async () => {
    world.dnsStuck = true;
    await cli(...move());
    expect((await cli('rollback', '--apply')).exit).toBe(0);
    expect(records(world.old)).toEqual(['server move E_DNS_VERIFY', 'server move rollback ok']);
    expect([world.old.lock, journal().closedAt !== undefined]).toEqual([undefined, true]);
  });

  test('a rollback that fails part way is recorded, and a move never frozen records its rollback too', async () => {
    world.dnsStuck = true;
    await cli(...move());
    world.dnsLost = true;
    expect((await cli('rollback', '--apply')).exit).toBe(5);
    expect(records(world.old).at(-1)).toBe('server move rollback E_PARTIAL');
    delete world.dnsLost;
    expect((await cli('rollback', '--apply')).exit).toBe(0);
    expect(records(world.old)).toEqual(['server move E_DNS_VERIFY', 'server move rollback E_PARTIAL', 'server move rollback ok']);
    world.dnsStuck = false;
    await cli('--to', toFile, '--copy-only', '--apply');
    expect((await cli('rollback', '--apply')).exit).toBe(0);
    expect(records(world.old).at(-1)).toBe('server move rollback ok');
    expect(world.old.lock).toBeUndefined();
  });

  test('a refused finish has no record; one that fails is on the new VM', async () => {
    await cli(...move());
    world.old.uncopied = [{item: 'volume:old', bytes: 1, what: ''}];
    expect((await cli('finish', '--apply')).error!.code).toBe('E_CONFIRM');
    expect(records(world.new)).toEqual(['server move ok']);
    const saved = keep();
    log.length = 0;
    await cli('finish', '--discard', 'volume:old', '--apply');
    const index = log.filter(l => !l.includes(' ')).indexOf('wipe');
    restore(saved);
    expect((await faulted({at: index, kill: false, after: false}, 'finish', '--discard', 'volume:old', '--apply')).exit).not.toBe(0);
    expect(records(world.new).at(-1)).toStartWith('server move finish E_');
    expect(world.new.lock).toBeUndefined();
  });

  test('a history that cannot be written changes nothing about the move', async () => {
    world.factsDiffer = true;
    const plain = await cli(...move());
    const broken = world.old;
    Object.defineProperty(broken, 'moveHistory', {configurable: true, get() { throw new Error('disk full'); }, set() {}});
    const again = await cli(...move());
    expect([again.exit, again.error!.code, again.error!.message]).toEqual([plain.exit, plain.error!.code, plain.error!.message]);
    world.factsDiffer = false;
    expect((await cli(...move())).exit).toBe(0);
    expect(records(world.new)).toEqual(['server move ok']);
  });
});
