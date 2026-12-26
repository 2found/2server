import { describe,expect,test } from 'bun:test';
import { OLD,allNames,calledOps,cli,faulted,faults,journal,keep,log,move,moved,outcome,output,printed,restore,restored,tick,toFile,useMoveWorld,world } from './fixtures/move-world';

useMoveWorld();

const stoppedAt: Record<string, () => Promise<void>> = {
  'after the copy': async () => { await cli('--to', toFile, '--copy-only', '--apply'); },
  'with the DNS switch failed': async () => { world.dnsStuck = true; await cli(...move()); world.dnsStuck = false; },
  'inside the freeze': async () => { await killedAt('fence', false); },
  'before the publish': async () => { await killedAt('storeSnapshot', false); },
  'published but not recorded': async () => { await killedAt('storeSnapshot', true); },
  'open and verified': async () => { await cli(...move()); },
};
async function killedAt(name: string, after: boolean) {
  const saved = keep();
  await cli(...move());
  const index = log.filter(l => !l.includes(' ')).indexOf(name);
  restore(saved);
  await faulted({at: index, kill: true, after}, ...move());
}
async function rollbackArgs(): Promise<string[]> {
  if (world.new.control !== 'live') return ['rollback', '--apply'];
  world.discardConfirmed = true;
  const since = journal().openedAt ?? world.new.currentSince!;
  return ['rollback', '--discard-since', since, '--apply'];
}

describe('rollback', () => {
  test('an account without sudo is told so, never that there is no move', async () => {
    await cli(...move());
    world.old.noSudo = true;
    for (const args of [['status'], ['rollback', '--apply'], ['finish']]) {
      const {exit, error} = await cli(...args);
      expect([args[0], exit, error?.code]).toEqual([args[0], 4, 'E_SUDO']);
    }
  });

  test('with no move in progress there is nothing to do', async () => {
    for (const args of [['rollback'], ['rollback', '--apply'], ['status'], ['finish', '--apply']])
      expect((await cli(...args)).data).toEqual({state: 'none'});
    expect(output()).toContain('No move in progress.');
  });

  for (const name of ['published but not recorded', 'open and verified']) {
    test(`read keys from a move stopped ${name}: none stay on the new VM, whatever fails`, async () => {
      world.old.readKeys = ['ci'];
      await stoppedAt[name]!();
      const base = keep(), args = await rollbackArgs();
      expect(base.world.new.readKeys).toEqual(name === 'open and verified' ? ['ci'] : undefined);
      log.length = 0;
      expect((await cli(...args)).exit).toBe(0);
      restored();
      expect([world.new.readKeys, world.old.readKeys]).toEqual([undefined, ['ci']]);
      const ops = calledOps();
      expect(ops).toContain('removeReadKeys');
      const failures: string[] = [];
      for (const plan of faults(ops)) {
        restore(base);
        world.discardConfirmed = args.includes('--discard-since');
        await faulted(plan, ...args);
        world.discardConfirmed = false;
        const again = world.new.control === 'live' ? await rollbackArgs() : ['rollback', '--apply'];
        const rerun = await cli(...again);
        const label = `call ${plan.at} ${plan.name} kill=${plan.kill} after=${plan.after}`;
        if (rerun.exit !== 0 || world.new.readKeys) failures.push(`${label}: ${rerun.error?.message ?? world.new.readKeys}`);
        failures.push(...world.violations.map(v => `${label}: ${v}`));
        world.violations = [];
        if (failures.length > 5) break;
      }
      expect(failures).toEqual([]);
    }, 60_000);
  }

  test('a read key revoked on the new VM stays revoked, whatever fails, and one added there is named', async () => {
    world.old.readKeys = ['ci', 'agent'];
    await cli(...move());
    world.new.readKeys = ['agent', 'later'];   // access remove ci, access add later
    const base = keep(), args = await rollbackArgs();
    log.length = 0;
    expect((await cli(...args)).exit).toBe(0);
    expect([world.old.readKeys, world.new.readKeys] as unknown[]).toEqual([['agent'], undefined]);
    expect(output()).toContain('stay revoked: ci');
    expect(output()).toContain('added on the new VM are gone (later)');
    const failures: string[] = [];
    for (const plan of faults(calledOps())) {
      restore(base);
      world.discardConfirmed = true;
      await faulted(plan, ...args);
      world.discardConfirmed = false;
      const rerun = await cli(...world.new.control === 'live' ? await rollbackArgs() : ['rollback', '--apply']);
      if (rerun.exit !== 0 || String(world.old.readKeys) !== 'agent' || world.violations.length)
        failures.push(`call ${plan.at} ${plan.name} kill=${plan.kill} after=${plan.after}: ${rerun.error?.message ?? world.old.readKeys} ${world.violations}`);
      world.violations = [];
      if (failures.length > 5) break;
    }
    expect(failures).toEqual([]);
  }, 60_000);

  test('when the new VM does not answer, the keys that may have been revoked are named', async () => {
    world.old.readKeys = ['ci'];
    await cli(...move());
    const stored = journal();
    stored.to.ssh = {kind: 'ssh', host: 'gone.example', user: 'deploy', port: 22};
    world.old.journal = JSON.stringify(stored);
    expect((await cli('rollback', '--discard-since', stored.openedAt!, '--apply')).exit).toBe(0);
    expect(output()).toContain('these work again: ci');
    // Confirmed: nobody could stop what still runs there.
    world.violations = [];
  });

  for (const [name, reach] of Object.entries(stoppedAt)) {
    test(`from a move stopped ${name}: every call can fail or kill, and the rerun ends the same`, async () => {
      await reach();
      const base = keep();
      const args = await rollbackArgs();
      log.length = 0;
      const first = await cli(...args);
      expect(first.exit).toBe(0);
      restored();
      expect(world.violations).toEqual([]);
      const ops = calledOps(), expected = outcome(true);
      const failures: string[] = [];
      for (const plan of faults(ops)) {
        restore(base);
        world.discardConfirmed = args.includes('--discard-since');
        await faulted(plan, ...args);
        const label = `call ${plan.at} ${plan.name} kill=${plan.kill} after=${plan.after}`;
        const rerun = await cli(...args);
        if (rerun.exit !== 0) failures.push(`${label}: rerun ${rerun.error!.code} ${rerun.error!.message}`);
        else if (JSON.stringify(outcome(true)) !== JSON.stringify(expected)) failures.push(`${label}: ${JSON.stringify(outcome(true))}`);
        failures.push(...world.violations.map(v => `${label}: ${v}`));
        world.violations = [];
        if (failures.length > 5) break;
      }
      expect(failures).toEqual([]);
    }, 60_000);
  }

  test('before the publish it loses nothing and says so first', async () => {
    await stoppedAt['before the publish']!();
    printed.length = 0;
    const before = outcome();
    const preview = await cli('rollback');
    expect(preview.exit).toBe(0);
    for (const line of ['No write was accepted', 'nothing is lost', 'returns 2 records,', 'Nothing changed. Pass --apply to run it.']) expect(output()).toContain(line);
    expect(outcome()).toEqual(before);
    printed.length = 0;
    await cli('rollback', '--apply');
    for (const line of [`dns      records point to ${OLD}`, 'old      unlocked, postgres, redis, monitoring, api healthy', 'new      copies stopped, no control state', `Back on ${OLD}. Downtime was`]) expect(output()).toContain(line);
    restored();
    // And a next try starts over, comparing what changed since the last one.
    log.length = 0; world.planted = 1;
    expect((await cli(...move())).exit).toBe(0);
    expect(log.find(l => l.startsWith('pass '))).toContain('since=yes');
    moved();
  });

  test('after the publish it needs the exact time and lists what is lost', async () => {
    await cli(...move());
    const since = journal().openedAt!, before = outcome();
    printed.length = 0;
    for (const args of [['rollback'], ['rollback', '--apply']]) {
      const absent = await cli(...args);
      expect([absent.exit, absent.error!.code]).toEqual([3, 'E_MOVE_OPENED']);
      expect(absent.error!.options.details).toMatchObject({openedAt: since, lossOnRollback: [{unit: 'postgres'}, {unit: 'api'}, {unit: 'redis'}]});
    }
    const wrong = await cli('rollback', '--discard-since', new Date(Date.parse(since) + 1000).toISOString(), '--apply');
    expect([wrong.exit, wrong.error!.code]).toEqual([3, 'E_CONFIRM']);
    for (const line of [`accepts writes since ${since}`, 'postgres    12 new or changed files, 184 MB', 'api         41 new or changed files', 'move back instead',
      `2srv server move rollback --discard-since ${since} --apply`]) expect(output()).toContain(line);
    expect(outcome()).toEqual(before);
    // From the updated connection, and after a deploy there moved `current`.
    world.new.currentSince = tick();
    world.discardConfirmed = true;
    expect((await cli('rollback', '--discard-since', since, '--apply')).exit).toBe(0);
    restored();
    expect(world.new.origin).toBeUndefined();
  });

  test('a marked rollback refuses the move until it is done', async () => {
    await stoppedAt['with the DNS switch failed']!();
    const saved = keep();
    log.length = 0;
    await cli('rollback', '--apply');
    const index = log.indexOf('closeDoor');
    restore(saved);
    await faulted({at: index, kill: true, after: false}, 'rollback', '--apply');
    expect(journal().rollingBackAt).toBeDefined();
    for (const args of [move(), ['--to', toFile]]) {
      const refused = await cli(...args);
      expect([refused.exit, refused.error!.code, refused.error!.options.hint]).toEqual([3, 'E_MOVE_INCOMPLETE', '2srv server move rollback --apply']);
    }
    expect((await cli('status')).data.state).toBe('rolling-back');
    expect((await cli('rollback', '--apply')).exit).toBe(0);
    restored();
  });

  test('a new VM that stops answering after the switch needs the time, then only the old one is restored', async () => {
    await stoppedAt['before the publish']!();
    const unreachable = world.new;
    // The fake resolves by name, so a different name is a VM that does not answer.
    const stored = journal();
    stored.to.ssh = {kind: 'ssh', host: 'gone.example', user: 'deploy', port: 22};
    world.old.journal = JSON.stringify(stored);
    const refused = await cli('rollback', '--apply');
    expect([refused.exit, refused.error!.code]).toEqual([3, 'E_MOVE_OPENED']);
    expect(refused.error!.options.details).toEqual({openedAt: stored.frozenAt, lossOnRollback: null});
    expect(output()).toContain('does not answer');
    const done = await cli('rollback', '--discard-since', stored.frozenAt!, '--apply');
    expect(done.exit).toBe(0);
    expect(done.result!.warnings!.join()).toContain('its Apps start again if it comes back');
    expect(world.old.running.size).toBe(4);
    expect(unreachable.control).toBe('none');
  });

  test('a new VM that no longer grants root may be open, so its writes are not dropped unasked', async () => {
    await stoppedAt['published but not recorded']!();
    world.new.noSudo = true;
    expect((await cli('status')).data.opened).toBeNull();
    const refused = await cli('rollback', '--apply');
    expect([refused.exit, refused.error!.code]).toEqual([3, 'E_MOVE_OPENED']);
    expect([world.old.control, world.old.running.size, journal().rollingBackAt]).toEqual(['tombstone', 0, undefined]);
  });

  test('a new VM that became someone else is left alone', async () => {
    await stoppedAt['after the copy']!();
    Object.assign(world.new, {control: 'live', owner: 'other', running: new Set(['postgres']), link: 'theirs'});
    const done = await cli('rollback', '--apply');
    expect(done.result!.warnings!.join()).toContain('holds another server');
    expect([world.new.control, world.new.link, world.new.running.size]).toEqual(['live', 'theirs', 1]);
    world.new.running.clear();
  });
});

describe('rollback when something around it fails', () => {
  test('records that cannot be returned do not keep the old VM down; the rollback stays open until they are', async () => {
    world.dnsStuck = true;
    await cli(...move());
    world.dnsLost = true;
    const partial = await cli('rollback', '--apply');
    expect([partial.exit, partial.error!.code, partial.error!.options.details!.cause]).toEqual([5, 'E_MOVE_INCOMPLETE', 'E_PARTIAL']);
    expect(output()).toContain('Set them back in Cloudflare');
    expect([...world.old.running].sort()).toEqual(allNames);
    expect(world.old.maintenance).toBeUndefined();
    expect(world.old.lock).toBeDefined();
    expect(journal().closedAt).toBeUndefined();
    delete world.dnsLost;
    expect((await cli('rollback', '--apply')).exit).toBe(0);
    restored();
  });

  test('before the DNS step no record is touched, so Cloudflare cannot stop the way back', async () => {
    world.dnsLost = true;
    await cli('--to', toFile, '--copy-only', '--apply');
    world.factsDiffer = true;
    expect((await cli(...move())).error!.options.step).toBe('start');
    expect((await cli('rollback', '--apply')).exit).toBe(0);
    restored();
  });

  test('the lock goes last: a kill before it leaves nothing that a later deploy could collide with', async () => {
    world.dnsStuck = true;
    await cli(...move());
    const saved = keep();
    log.length = 0;
    await cli('rollback', '--apply');
    const ops = calledOps(), last = ops.lastIndexOf('release');
    expect(ops.slice(last + 1)).toEqual([]);
    restore(saved);
    await faulted({at: last, kill: true, after: false}, 'rollback', '--apply');
    expect([journal().closedAt !== undefined, world.old.lock !== undefined]).toEqual([true, true]);
    await cli('rollback', '--apply');
    expect(world.old.lock).toBeUndefined();
  });
});

describe('finish', () => {
  test('is refused before verify and when the new VM does not serve', async () => {
    await stoppedAt['published but not recorded']!();
    for (const args of [['finish'], ['finish', '--apply']]) {
      const early = await cli(...args);
      expect([early.exit, early.error!.code]).toEqual([3, 'E_MOVE_INCOMPLETE']);
    }
    expect((await cli(...move())).exit).toBe(0);
    world.new.control = 'none';
    expect((await cli('finish', '--apply')).error!.code).toBe('E_MOVE_INCOMPLETE');
    expect(world.old.files['path:/opt/2server/data/postgres']).toBeDefined();
  });

  test('once a wipe has started the way back is refused without blocking finish', async () => {
    await cli(...move());
    const saved = keep();
    log.length = 0;
    await cli('finish', '--apply');
    const wiped = calledOps().indexOf('wipe');
    restore(saved);
    await faulted({at: wiped, kill: true, after: true}, 'finish', '--apply');
    expect(journal().closedAt).toBeUndefined();
    const back = await cli('rollback', '--discard-since', journal().openedAt!, '--apply');
    expect([back.exit, back.error!.code, back.error!.options.hint]).toEqual([3, 'E_MOVE_INCOMPLETE', 'If server move finish was started, run: 2srv server move finish --apply']);
    expect(journal().rollingBackAt).toBeUndefined();
    expect(world.new.control).toBe('live');
    expect((await cli('finish', '--apply')).exit).toBe(0);
  });

  test('data the move did not copy is listed, and nothing is deleted until every item is named', async () => {
    await cli(...move());
    const files = {item: 'path:/opt/2server/data/removed', bytes: 4096, what: ''}, uploads = {item: 'volume:two-prod-gone-files-blue', bytes: 2e6, what: 'gone'};
    world.old.uncopied = [files, uploads];
    const base = keep();
    printed.length = 0;
    expect((await cli('finish')).data).toMatchObject({state: 'preview', uncopied: [files, uploads]});
    const command = `2srv server move finish --ssh deploy@old.example --discard '${files.item},${uploads.item}' --apply`;
    for (const line of ['Not copied by the move', files.item, uploads.item, command]) expect(output()).toContain(line);
    log.length = 0;
    // `all` and patterns are names like any other: not in the list.
    for (const named of [[], ['--discard', files.item], ['--discard', 'volume:other'], ['--discard', 'volume:*,path:*']]) {
      const refused = await cli('finish', ...named, '--apply');
      expect([refused.exit, refused.error!.code]).toEqual([3, 'E_CONFIRM']);
      expect(refused.error!.options.details!.uncopied).toEqual([files, uploads]);
      expect(refused.error!.options.hint).toContain(command);
    }
    expect((await cli('finish', '--discard', 'volume:other', '--apply')).error!.message).toContain('not in the list: volume:other');
    expect(calledOps()).not.toContain('wipe');
    const unknown = await cli('finish', '--discard', `${files.item},${uploads.item},volume:typo`, '--apply');
    expect([unknown.exit, unknown.error!.code, unknown.error!.message]).toEqual([3, 'E_CONFIRM', expect.stringContaining('volume:typo')]);
    expect((await cli('finish', '--discard', 'all', '--apply')).exit).not.toBe(0);
    expect(world.old.uncopied).toEqual([files, uploads]);
    log.length = 0;
    const args = ['finish', '--discard', `${files.item},${uploads.item}`, '--apply'];
    expect((await cli(...args)).exit).toBe(0);
    const ops = calledOps(), expected = outcome();
    // A repeat after a crash asks for nothing that was already named.
    for (const plan of faults(ops)) {
      restore(base);
      await faulted(plan, ...args);
      expect((await cli('finish', ...(world.old.accepted ? [] : args.slice(1, 3)), '--apply')).exit).toBe(0);
      expect(outcome()).toEqual(expected);
    }
  }, 60_000);

  test('a name may hold a comma, and data of containers left behind is shown without asking', async () => {
    await cli(...move());
    const dump = {item: 'path:/opt/2server/data/a,b.sql', bytes: 5, what: ''};
    world.old.uncopied = [dump];
    world.old.stays = [{item: 'volume:cron-data', bytes: 7000, what: 'of container cron-runner'}];
    printed.length = 0;
    expect((await cli('finish')).data).toMatchObject({leftBehind: world.old.stays});
    expect(output()).toContain('gone when you delete the VM');
    expect(output()).toContain('volume:cron-data');
    expect((await cli('finish', '--discard', dump.item, '--apply')).data).toMatchObject({state: 'finished', leftBehind: [{item: 'volume:cron-data'}]});
  });

  test('previews, wipes, and survives a failure or a kill at every call', async () => {
    await cli(...move());
    const base = keep();
    printed.length = 0;
    const preview = await cli('finish');
    expect(preview.data).toMatchObject({state: 'preview', directories: 3, volumes: 1});
    expect(output()).toContain(`Wipe ${OLD}: secrets, certificates, App env files, 3 data directories, 1 volume (`);
    expect(world.old.files['path:/opt/2server/data/redis']).toBeDefined();
    log.length = 0;
    const done = await cli('finish', '--apply');
    expect(done.exit).toBe(0);
    expect(output()).toContain(`Wiped ${OLD}. It still refuses 2server commands.`);
    expect(output()).toContain('at your provider');
    const ops = calledOps(), expected = outcome();
    expect(world.old.volumes.size).toBe(0);
    expect(world.old.control).toBe('tombstone');
    expect((await cli('status')).data).toEqual({state: 'none'});
    expect(world.new.origin).toBeUndefined();
    for (const plan of faults(ops)) {
      restore(base);
      await faulted(plan, 'finish', '--apply');
      expect((await cli('finish', '--apply')).exit).toBe(0);
      expect(outcome()).toEqual(expected);
      expect(world.violations).toEqual([]);
      expect(world.new.origin).toBeUndefined();
    }
  }, 60_000);
});
