import { describe,expect,test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { moveSteps,type MoveJournal } from '../src/modules/move/domain/journal';
import { estimateDowntime,formatBytes,formatDuration } from '../src/modules/move/domain/steps';
import { messageOf } from '../src/modules/move/application/context';
import { unitTrees } from '../src/modules/move/domain/trees';
import { setJson } from '../src/shared/cli/output';
import { CliError } from '../src/shared/domain/errors';
import { NEW,OLD,SECRET,afterOpenRunning,calledOps,cli,config,connectionTo,dir,fakes,faulted,faults,install,invoke,journal,log,move,moved,newWorld,outcome,output,printed,publicKey,reads,tick,toFile,unit,units,useMoveWorld,world } from './fixtures/move-world';

useMoveWorld();

describe('pure rules', () => {
  test('sizes, durations, trees and the estimate', () => {
    expect([formatBytes(18.4e9), formatBytes(310e6), formatBytes(0)]).toEqual(['18.4 GB', '310 MB', '0 B']);
    expect([formatDuration(63), formatDuration(8), formatDuration(7800)]).toEqual(['1m 03s', '8s', '2h 10m']);
    const trees = unitTrees([unit('a', 'app', 'after-open', {paths: ['/srv/a/', '/srv/a/b'], volumes: ['v']}), unit('b', 'app', 'after-open', {paths: ['/srv/a'], volumes: ['v']})]);
    expect(trees).toEqual([{kind: 'path', name: '/srv/a'}, {kind: 'volume', name: 'v'}]);
    expect(estimateDowntime(config, units(), {bytes: 1})).toBeNull();
    expect(estimateDowntime(config, units(), {bytes: 1, lastPassBytes: 200e6, bytesPerSecond: 100e6})).toEqual({stop: 60, copy: 4, total: 124});
    expect(estimateDowntime(config, [units()[3]!], {bytes: 1, lastPassBytes: 0})!.total).toBe(105);
  });

  test('a long tool error keeps what failed and its last lines', () => {
    const short = messageOf(new Error(`rsync failed (exit 11):\n${'x'.repeat(2000)}\nNo space left on device`));
    expect([short.startsWith('rsync failed (exit 11):\n…'), short.endsWith('No space left on device'), short.length <= 500]).toEqual([true, true, true]);
    expect(messageOf(new Error('short'))).toBe('short');
  });
});

describe('preview', () => {
  test('lists what moves and changes nothing', async () => {
    const before = outcome();
    const {exit, data} = await cli('--to', toFile);
    expect(exit).toBe(0);
    expect(data).toMatchObject({state: 'preview', from: {address: OLD, os: 'debian-12'}, to: {address: NEW, os: 'debian-13'}, notOnVm: ['links'], downtimeSeconds: null, blockers: []});
    expect(data.units.map((u: any) => [u.name, u.kind, u.start])).toEqual(units().map(u => [u.name, u.kind, u.start]));
    expect(data.dns).toEqual([{host: 'example.com', from: OLD, to: NEW}, {host: 'www.example.com', from: OLD, to: NEW}]);
    for (const fact of ['App, 2 replicas, volume uploads', 'read-only until the switch', 'starts after the switch', 'template postgres', 'Not on this VM: links (url-shortener)',
      'installs rsync and wireguard-tools', 'unknown until a copy pass has run', 'history starts again', 'Nothing changed.']) expect(output()).toContain(fact);
    expect(outcome()).toEqual(before);
    expect(world.old.journal).toBeUndefined();
    expect(log.filter(c => /^(write|set|store|fence|acquire|takeLease|ensure|start|copy|pull|send|run|install|apply|reset)/.test(c))).toEqual([]);
  });

  test('blockers answer 3 before the first change, as text and as one JSON object', async () => {
    world.blockers = [{code: 'backup-destination', subject: 'postgres', reason: 'backup bucket name would change', fix: 'set spec.backup.destination'}];
    world.dnsBlockers = [{host: 'www.example.com', reason: 'points to 192.0.2.77'}];
    world.new.arch = 'aarch64';
    const before = outcome();
    for (const args of [['--to', toFile], move()]) {
      const {exit, error} = await cli(...args);
      expect([exit, error!.code]).toEqual([3, 'E_MOVE_BLOCKED']);
    }
    expect(output()).toContain('Move prod: cannot start. 3 things need a decision.');
    expect(output()).toContain('E_MOVE_BLOCKED: 3 blockers; nothing changed');
    expect(outcome()).toEqual(before);
    expect(world.old.journal).toBeUndefined();
    printed.length = 0;
    setJson(true);
    await cli(...move());
    const envelopes = printed.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({ok: false, server: 'prod', error: {code: 'E_MOVE_BLOCKED', step: 'prepare', retryable: false, hint: 'Fix each blocker and run the same command again'}});
    expect(envelopes[0].error.details.blockers.map((b: any) => [b.code, b.subject])).toEqual([['arch', 'arch'], ['backup-destination', 'postgres'], ['dns', 'www.example.com']]);
  });

  test('the target must be empty, or an old VM whose move is finished', async () => {
    Object.assign(world.new, {control: 'live'});
    expect((await cli(...move())).error!.options.details).toMatchObject({blockers: [{code: 'target'}]});
    Object.assign(world.new, {control: 'tombstone', owner: 'prod:moved'});
    expect((await cli(...move())).error!.message).toBe('1 blocker; nothing changed');
    const finished: MoveJournal = {version: 1, id: crypto.randomUUID(), server: 'prod', startedAt: tick(), to: {ssh: config.ssh, disks: []}, done: {}, leaveBehind: [], measured: {bytes: 0}};
    world.new.journal = JSON.stringify({...finished, closedAt: tick()});
    expect((await cli(...move())).exit).toBe(0);
    expect(log).toContain('resetFinished');
    moved();
  });
});

describe('move', () => {
  test('runs the steps in order and nothing that acts on its own starts before the publish', async () => {
    const {exit, data} = await cli(...move());
    expect(exit).toBe(0);
    moved();
    expect(journal().done).toContainAllKeys([...moveSteps]);
    expect(world.old.lock).toBeDefined(); // the fenced VM stays locked
    expect(world.new.lock).toBeUndefined();
    expect(world.new.promoted).toBe(true);
    expect(world.new.timers.size).toBe(2);
    expect(data).toMatchObject({state: 'done', openedAt: journal().openedAt, downtimeSeconds: journal().measured.downtimeSeconds});
    expect(data.expectedDowntimeSeconds).toBeGreaterThan(0);
    const order = ['setup', 'copyPass', 'pullImage', 'acquire', 'writeUnits', 'setMaintenance', 'fence', 'applyOriginSwitch', 'storeSnapshot', 'clearMaintenance', 'verifyPublic', 'saveConnection'];
    expect(order.map(name => log.indexOf(name))).toEqual(order.map(name => log.indexOf(name)).sort((a, b) => a - b));
    expect(log.indexOf('send img-postgres')).toBeGreaterThan(-1);
    for (const line of ['copy     pass 1', 'images   4 images on the new VM', 'freeze   maintenance page on, 4 units stopped', 'sync     ', 'start    postgres, redis', 'dns      2 records switched',
      'open     new VM accepts writes since', 'verify   2 domain', `Moved prod to ${NEW}.`, 'This connection file was updated: .2server/connection.yaml',
      '2srv connect --ssh deploy@new.example', '2srv server move finish --ssh deploy@old.example']) expect(output()).toContain(line);
    for (const hidden of [SECRET, 'SCRIPTBODY']) expect(output()).not.toContain(hidden);
    expect(process.env.APP_DATABASE_URL).toBeUndefined();
    // A rerun only repeats the result, from either connection.
    const again = outcome();
    for (const target of ['new.example', 'old.example']) {
      connectionTo(target);
      expect((await cli(...move())).data.state).toBe('done');
    }
    connectionTo('new.example');
    expect(outcome()).toEqual(again);
  });

  test('the last pass compares until nothing differs, from the last warm pass', async () => {
    world.planted = 2;
    await cli(...move());
    const passes = log.filter(l => l.startsWith('pass '));
    expect(passes[0]).toBe('pass since=no running=4 fixed=0');
    expect(passes.filter(l => l.includes('running=0')).map(l => l.at(-1))).toEqual(['1', '1', '0']);
    expect(passes.slice(1).every(l => l.includes('since=yes'))).toBe(true);
    newWorld(); connectionTo('old.example'); world.planted = 99;
    const {exit, error} = await cli(...move());
    expect([exit, error!.options.step]).toEqual([5, 'sync']);
    expect(world.new.control).toBe('none');
  });

  test('--copy-only copies, estimates and leaves the Apps alone; the next run goes on', async () => {
    const {exit, data} = await cli('--to', toFile, '--copy-only', '--apply');
    expect([exit, data.state]).toEqual([0, 'copied']);
    expect(world.old.running.size).toBe(4);
    expect(world.old.lock).toBeUndefined();
    for (const fact of ['were not touched and keep running', 'Expected downtime: at most', 'start and DNS 60s', `Next: 2srv server move --to ${toFile} --apply`]) expect(output()).toContain(fact);
    const status = await cli('status');
    expect(status.data).toMatchObject({state: 'incomplete', step: 'freeze', opened: false, visitors: 'normal', lossOnRollback: []});
    expect((await cli('--to', toFile)).data.downtimeSeconds).toBeGreaterThan(0);
    log.length = 0;
    await cli(...move());
    expect(log.indexOf('copyPass')).toBeLessThan(log.indexOf('fence'));
    moved();
  });

  test('a second process, another target and --copy-only after the freeze are refused', async () => {
    world.dnsStuck = true;
    await cli(...move());
    world.old.lease = true;
    const before = outcome();
    expect((await invoke(move())).error!.code).toBe('E_LOCKED');
    expect((await invoke(['rollback', '--apply'])).error!.code).toBe('E_LOCKED');
    const other = join(dir, 'other.json');
    writeFileSync(other, JSON.stringify({ssh: {kind: 'ssh', host: 'third.example', user: 'deploy'}}));
    const different = await cli('--to', other, '--apply');
    expect([different.exit, different.error!.code, different.error!.options.hint]).toEqual([3, 'E_MOVE_INCOMPLETE', '2srv server move status']);
    const copyOnly = await cli('--to', toFile, '--copy-only', '--apply');
    expect([copyOnly.exit, copyOnly.error!.code]).toEqual([3, 'E_MOVE_INCOMPLETE']);
    expect(outcome()).toEqual(before);
  });

  test('a blocker that appears during the copy is found under the lock, which is released', async () => {
    world.lateBlocker = true;
    const {exit, error} = await cli(...move());
    expect([exit, error!.code, error!.options.step]).toEqual([3, 'E_MOVE_BLOCKED', 'freeze']);
    expect(world.old.lock).toBeUndefined();
    expect(journal().frozenAt).toBeUndefined();
    expect(world.old.running.size).toBe(4);
    expect(world.old.maintenance).toBeUndefined();
  });

  test('a deploy holding the server lock passes through as E_LOCKED with nothing frozen', async () => {
    world.old.lock = 'someone-else';
    const {exit, error} = await cli(...move());
    expect([exit, error!.code]).toEqual([3, 'E_LOCKED']);
    expect(world.old.lock).toBe('someone-else');
    expect(journal().frozenAt).toBeUndefined();
  });

  test('facts that differ stop the move before the publish and print no values', async () => {
    world.factsDiffer = true;
    const {exit, error} = await cli(...move());
    expect([exit, error!.code, error!.options.step]).toEqual([5, 'E_MOVE_INCOMPLETE', 'start']);
    expect(error!.message).toContain('postgres');
    expect(output()).not.toContain('cluster-1');
    expect(world.new.control).toBe('none');
    expect(afterOpenRunning(world.new)).toBe(false);
  });

  test('a DNS switch that fails returns the records, keeps the page and resumes', async () => {
    world.dnsStuck = true;
    const {exit, error} = await cli(...move());
    expect([exit, error!.code]).toEqual([5, 'E_MOVE_INCOMPLETE']);
    expect(error!.options).toMatchObject({step: 'dns', retryable: true, details: {cause: 'E_DNS_VERIFY', opened: false, lossOnRollback: [], visitors: 'maintenance'}});
    expect(Object.values(world.dns)).toEqual([OLD, OLD]);
    expect(world.old.maintenance).toBeDefined();
    for (const line of ['2 records returned to 203.0.113.10', 'E_DNS_VERIFY: public HTTPS', 'No write was accepted on the new VM, so nothing can be lost.',
      `Continue: 2srv server move --to ${toFile} --apply`, 'Go back:  2srv server move rollback --apply']) expect(output()).toContain(line);
    printed.length = 0;
    const status = await cli('status');
    expect(status.data).toMatchObject({state: 'incomplete', step: 'dns', opened: false, visitors: 'maintenance', lossOnRollback: []});
    for (const line of ['prepare copy images freeze sync start', 'failed ', 'open verify', 'maintenance page since', 'Rollback now loses nothing.']) expect(output()).toContain(line);
    expect((await cli('rollback')).result!.lines.join('\n')).toContain('Starts 4 units on the old VM, returns 0 records (already back)');
    setJson(true); printed.length = 0;
    await cli('status');
    expect(JSON.parse(printed.find(l => l.startsWith('{'))!)).toMatchObject({ok: true, command: 'server move status', server: 'prod', data: {state: 'incomplete'}});
    setJson(false); printed.length = 0;
    world.dnsStuck = false;
    expect((await cli(...move())).exit).toBe(0);
    expect(output()).toContain('resume   continuing at step dns (started ');
    expect(journal().failed).toBeUndefined();
    moved();
  });

  test('--json answers one object for a preview, an incomplete run and a finished one', async () => {
    setJson(true);
    const envelope = async (...args: string[]) => {
      printed.length = 0;
      await cli(...args);
      const objects = printed.filter(l => l.startsWith('{'));
      expect(objects).toHaveLength(1);
      return JSON.parse(objects[0]!);
    };
    const head = {schema: '2server.cli/v1', command: 'server move', server: 'prod'};
    expect(await envelope('--to', toFile)).toMatchObject({...head, ok: true, data: {state: 'preview'}});
    world.dnsStuck = true;
    expect(await envelope(...move())).toMatchObject({...head, ok: false,
      error: {code: 'E_MOVE_INCOMPLETE', step: 'dns', retryable: true, details: {cause: 'E_DNS_VERIFY', opened: false, lossOnRollback: [], visitors: 'maintenance'}}});
    world.dnsStuck = false;
    const done = await envelope(...move());
    expect(done).toMatchObject({...head, ok: true, data: {state: 'done', dns: [{host: 'example.com', from: OLD, to: NEW}, {host: 'www.example.com'}]}});
    expect(done.data).toContainAllKeys(['state', 'openedAt', 'downtimeSeconds', 'expectedDowntimeSeconds', 'dns', 'next']);
  });

  test('status and a failure say so when the edge that visitors reach is stopped', async () => {
    world.dnsStuck = true;
    await cli(...move());
    expect((await cli('status')).data.visitors).toBe('maintenance');
    world.old.edgeStopped = true;
    printed.length = 0;
    expect((await cli('status')).data.visitors).toBe('unreachable');
    expect(output()).toContain('no page: the web server (Caddy) of the old VM is stopped');
    expect(output()).not.toContain('maintenance page');
    const again = await cli(...move());
    expect(again.error!.options.details!.visitors).toBe('unreachable');
    expect(output()).not.toContain('see the maintenance page');
  });

  test('two VMs that need different SSH keys are refused before anything changes', async () => {
    world.new.key = '/keys/new';
    const file = join(dir, 'other-key.json');
    writeFileSync(file, JSON.stringify({ssh: {kind: 'ssh', host: 'new.example', user: 'deploy', identityFile: '/keys/new'}, originIp: NEW}));
    const refused = await cli('--to', file, '--apply');
    expect(refused.error!.options.details!.blockers).toMatchObject([{code: 'ssh-key'}]);
    expect(calledOps().filter(o => !reads.test(o) && o !== 'takeLease')).toEqual([]);
  });

  test('the preview says that a maintenance page set by hand ends with the move', async () => {
    world.old.maintenance = {marker: 'mine'};
    await cli('--to', toFile);
    expect(output()).toContain('the maintenance page of web ends with the move');
  });

  test('read-only keys follow the server, only once the new VM has its own state', async () => {
    world.old.readKeys = ['ci', 'agent'];
    await cli('--to', toFile);
    expect(output()).toContain('read-only keys move with the server (ci, agent)');
    expect(calledOps().filter(o => o === 'installReadKeys' || o === 'removeReadKeys')).toEqual([]);
    printed.length = 0; log.length = 0;
    const {exit, data} = await cli(...move());
    expect(exit).toBe(0);
    moved();
    expect([world.new.readKeys, world.old.readKeys]).toEqual([['ci', 'agent'], ['ci', 'agent']]);
    expect(data.readKeys).toEqual({moved: ['ci', 'agent'], failed: []});
    expect(log.indexOf('installReadKeys')).toBeGreaterThan(log.indexOf('storeSnapshot'));
    for (const line of ['Read keys ci, agent work on the new VM', 'new connection file',
      '2srv server access show ci --ssh deploy@new.example', '2srv server access show agent --ssh deploy@new.example']) expect(output()).toContain(line);
    // A rerun repeats it from the journal.
    printed.length = 0;
    await cli(...move());
    expect(output()).toContain('server access show agent');
  });

  test('keys a new VM held before are gone before it has state again', async () => {
    Object.assign(world.new, {readKeys: ['revoked']});
    world.old.readKeys = ['ci'];
    await cli(...move());
    expect(world.new.readKeys).toEqual(['ci']);
    expect(log.indexOf('removeReadKeys')).toBeLessThan(log.indexOf('storeSnapshot'));
    newWorld(); connectionTo('old.example'); log.length = 0;
    Object.assign(world.new, {readKeys: ['revoked']});
    await cli(...move());
    expect(world.new.readKeys).toBeUndefined();
  });

  test('a new VM that would keep the keys out blocks the move while Apps run', async () => {
    world.old.readKeys = ['ci', 'agent'];
    for (const [setup, subjects] of [[() => { world.new.fullLogins = ['agent']; }, ['access:agent']],
      [() => { world.new.sshRefuses = 'sshd would not let two-read in: AllowUsers'; }, ['access:keys']]] as const) {
      delete world.new.fullLogins; setup();
      const {exit, error} = await cli(...move());
      expect([exit, error!.code]).toEqual([3, 'E_MOVE_BLOCKED']);
      expect((error!.options.details!.blockers as {subject: string}[]).map(b => b.subject)).toEqual([...subjects]);
      expect([world.old.running.size, world.old.maintenance, world.new.readKeys]).toEqual([4, undefined, undefined]);
    }
  });

  test('a key refused after the publish does not stop the server, and the command to add it is printed', async () => {
    world.old.readKeys = ['ci', 'agent'];
    const check = fakes.checkReadKeys!;
    fakes.checkReadKeys = () => [];
    install();
    try {
      world.new.fullLogins = ['agent'];
      const {exit, data, result} = await cli(...move());
      expect(exit).toBe(0);
      moved();
      expect(data.readKeys).toEqual({moved: ['ci'], failed: ['agent']});
      expect(result!.warnings!.join()).toContain('read key agent was not installed');
      expect(output()).toContain(`echo '${publicKey('agent')}' > agent.pub && 2srv server access add agent --public-key agent.pub --ssh deploy@new.example --apply`);
      // The whole install refused.
      newWorld(); connectionTo('old.example'); world.old.readKeys = ['ci']; world.new.sshRefuses = 'ForceCommand';
      const refused = await cli(...move());
      expect([refused.exit, refused.data.readKeys]).toEqual([0, {moved: [], failed: ['ci']}]);
      moved();
    } finally { fakes.checkReadKeys = check; install(); }
  });

  test('with read keys, every call can still fail or kill, and the rerun installs them', async () => {
    const start = () => { newWorld(); connectionTo('old.example'); world.old.readKeys = ['ci']; world.new.readKeys = ['revoked']; printed.length = 0; log.length = 0; };
    start();
    await cli(...move());
    const ops = calledOps(), expected = outcome();
    expect(expected.new.readKeys).toEqual(['ci']);
    const failures: string[] = [];
    for (const plan of faults(ops).filter(p => p.at >= ops.indexOf('storeSnapshot') - 4 || /ReadKeys$/.test(p.name))) {
      start();
      await faulted(plan, ...move());
      const rerun = await cli(...move());
      const label = `call ${plan.at} ${plan.name} kill=${plan.kill} after=${plan.after}`;
      if (rerun.exit !== 0 || JSON.stringify(outcome()) !== JSON.stringify(expected)) failures.push(`${label}: ${rerun.error?.message ?? JSON.stringify(outcome())}`);
      failures.push(...world.violations.map(v => `${label}: ${v}`));
      world.violations = [];
      if (failures.length > 5) break;
    }
    expect(failures).toEqual([]);
  }, 60_000);

  test('the preview lists every record that stays, with the reason', async () => {
    world.dnsKept = ["shop.example.com: A record to 192.0.2.99 is not 2server's"];
    expect((await cli('--to', toFile)).data.dnsKept).toEqual([{host: 'shop.example.com', reason: "A record to 192.0.2.99 is not 2server's"}]);
    expect(output()).toContain(`Cloudflare records that stay\n  ${world.dnsKept[0]}`);
  });

  test('a failed step keeps the hint of its cause', async () => {
    const wait = fakes.waitForHandshake!;
    fakes.waitForHandshake = () => { throw new CliError('E_LINK_DOWN', 'no answer on UDP 51820', {hint: 'Allow outbound UDP 51820 on both VMs.'}); };
    install();
    const {exit, error} = await cli(...move());
    fakes.waitForHandshake = wait;
    install();
    expect([exit, error!.options.details!.cause]).toEqual([5, 'E_LINK_DOWN']);
    expect(output()).toContain('Allow outbound UDP 51820');
    expect(output()).toContain('Apps keep running on the old VM');
  });

  test('a lost connection in a step answers E_MOVE_INCOMPLETE with the real cause', async () => {
    await cli(...move());
    const index = log.filter(l => !l.startsWith('pass ') && !l.startsWith('send ')).indexOf('applyOriginSwitch');
    newWorld(); connectionTo('old.example');
    const {exit, error} = await faulted({at: index, kill: false, after: false}, ...move());
    expect([exit, error!.options.details!.cause]).toEqual([5, 'E_SSH_UNREACHABLE']);
    expect((await cli(...move())).exit).toBe(0);
    moved();
  });

  test('a lost publish answer is settled by reading the new VM', async () => {
    await cli(...move());
    const publish = log.filter(l => !l.startsWith('pass ') && !l.startsWith('send ')).indexOf('storeSnapshot');
    // Published but the answer was lost: goes forward in the same run.
    newWorld(); connectionTo('old.example');
    expect((await faulted({at: publish, kill: false, after: true}, ...move())).exit).toBe(0);
    moved();
    // Not published: fails, says nothing was accepted, and the next run publishes.
    newWorld(); connectionTo('old.example');
    const failed = await faulted({at: publish, kill: false, after: false}, ...move());
    expect(failed.error!.options.details).toMatchObject({opened: false});
    expect(world.new.control).toBe('none');
    expect((await cli(...move())).exit).toBe(0);
    moved();
    // Published, then the process died before the journal heard of it.
    newWorld(); connectionTo('old.example'); printed.length = 0;
    await faulted({at: publish, kill: true, after: true}, ...move());
    expect(journal().openedAt).toBeUndefined();
    const status = await cli('status');
    expect(status.data).toMatchObject({opened: true, openedAt: world.new.currentSince});
    const refused = await cli('rollback', '--apply');
    expect([refused.exit, refused.error!.code]).toEqual([3, 'E_MOVE_OPENED']);
    log.length = 0;
    expect((await cli(...move())).exit).toBe(0);
    expect(log).not.toContain('storeSnapshot');
    moved();
  });

  test('a failure after the publish says open and never offers a free rollback', async () => {
    await cli(...move());
    const index = log.filter(l => !l.startsWith('pass ') && !l.startsWith('send ')).indexOf('clearMaintenance');
    newWorld(); connectionTo('old.example'); printed.length = 0;
    const {error} = await faulted({at: index, kill: false, after: false}, ...move());
    expect(error!.options.details).toMatchObject({opened: true, lossOnRollback: null});
    expect(output()).toContain('The new VM is open');
    expect(output()).not.toContain('rollback --apply');
  });

  test('every call of a move can fail or kill the process, and the rerun ends the same', async () => {
    await cli(...move());
    const ops = calledOps(), expected = outcome();
    expect(ops.length).toBeGreaterThan(80);
    const failures: string[] = [];
    for (const plan of faults(ops)) {
      newWorld(); connectionTo('old.example'); printed.length = 0; log.length = 0;
      const name = `call ${plan.at} ${plan.name} kill=${plan.kill} after=${plan.after}`;
      await faulted(plan, ...move());
      const rerun = await cli(...move());
      if (rerun.exit !== 0) failures.push(`${name}: rerun ${rerun.error!.code} ${rerun.error!.message}`);
      else if (JSON.stringify(outcome()) !== JSON.stringify(expected)) failures.push(`${name}: ${JSON.stringify(outcome())}`);
      failures.push(...world.violations.map(v => `${name}: ${v}`));
      if (output().includes(SECRET) || output().includes('SCRIPTBODY')) failures.push(`${name}: leaked`);
      world.violations = [];
      if (failures.length > 5) break;
    }
    expect(failures).toEqual([]);
  }, 60_000);
});

// Leaves the world where a move stopped, to go back from.
test('usage errors answer 2 and name no value', async () => {
  for (const args of [[], ['--apply'], ['--to'], ['--to', toFile, '--to', toFile], ['--to', toFile, '--wat'], ['status', '--apply'], ['finish', 'extra'],
    ['rollback', '--discard-since', 'yesterday'], ['--to', toFile, '--endpoint', 'host.example'], ['--to', toFile, '--ssh', 'nobody']]) {
    const {exit, error} = await cli(...args);
    expect([args.join(' '), exit, error!.code]).toEqual([args.join(' '), 2, 'E_USAGE']);
  }
  const same = join(dir, 'same.json');
  writeFileSync(same, JSON.stringify({ssh: {kind: 'ssh', host: 'old.example', user: 'other'}}));
  expect((await cli('--to', same, '--apply')).error!.code).toBe('E_USAGE');
  writeFileSync(same, JSON.stringify({ssh: {kind: 'ssh', host: SECRET, user: 'x y'}}));
  const invalid = await cli('--to', same);
  expect([invalid.exit, invalid.error!.code]).toEqual([2, 'E_INVALID_FILE']);
  expect(invalid.error!.message).not.toContain(SECRET);
  expect(world.old.journal).toBeUndefined();
});
