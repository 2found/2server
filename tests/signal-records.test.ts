// A signal while a command saves its result: one record, and no lock taken again.
// In a file of its own, since a signal ends the process these tests share.
import { afterEach,expect,test } from 'bun:test';
import { configSchema,type Config } from '../src/modules/config/application/config';
import { controlOperations } from '../src/modules/control/application/operations';
import { historyEntries } from '../src/modules/control/domain/history';
import { maintenanceCliOperations,maintenanceCommand } from '../src/modules/domains/cli/maintenance';
import { moveOperations } from '../src/modules/move/application/operations';
import { onSignals } from '../src/shared/infrastructure/interrupt';
import { cli,invoke,journal,move,useMoveWorld,world } from './fixtures/move-world';

useMoveWorld();
// Starts the state of a command afresh for what runs next.
afterEach(() => onSignals(true).off());

test('a signal while a finished rollback gives its lock back takes no lock and adds no record', async () => {
  world.dnsStuck = true;
  await cli(...move());
  const signals = onSignals(true), release = moveOperations.release;
  // The VM releases; the answer never arrives.
  moveOperations.release = async (c, token) => {
    await release(c, token);
    if (journal().closedAt) { process.emit('SIGINT'); await new Promise(() => {}); }
  };
  try {
    void invoke(['rollback', '--apply']);
    await expect(signals.ended).rejects.toThrow();
  } finally { signals.off(); moveOperations.release = release; }
  expect(journal().closedAt).toBeDefined();
  expect(world.old.lock).toBeUndefined();
  const records = historyEntries(world.old.snapshots[world.old.revision!]!.state).map(e => `${e.action} ${e.ok ? 'ok' : e.code}`).reverse();
  expect(records).toEqual(['server move E_DNS_VERIFY', 'server move rollback ok']);
});

test('a signal while the result is being saved leaves one record, not one of each outcome', async () => {
  const saved = {...maintenanceCliOperations};
  const c = configSchema.parse({version:1,name:'prod',ssh:{kind:'ssh',host:'192.0.2.10',user:'operator'},edge:{mode:'managed'},
    domains:[{name:'web',zone:'example.com',hosts:['example.com'],upstream:{kind:'proxy',target:'web:8080'}}]});
  const original = {...controlOperations};
  let current:any = {version:1,revision:crypto.randomUUID(),config:c,env:{},state:{}}, uploaded:any, locked = false, commits = 0;
  Object.assign(controlOperations, {
    lockEvent: () => {},
    upload: async (_:Config, files:Record<string,string>) => { uploaded = JSON.parse(files['snapshot.json']!); },
    remote: async (_:Config, script:string) => {
      const request = script.match(/b64decode\(\\?'([A-Za-z0-9+/=]+)\\?'\)/)?.[1];
      if (script.includes('PY_CONTROL_LOCK') && request) { locked = JSON.parse(atob(request)).action === 'acquire'; return ''; }
      if (script.includes('PY_PRIVATE_SNAPSHOT')) return JSON.stringify(current);
      if (script.includes('ln -s revisions/')) { current = uploaded; if (++commits === 1) process.emit('SIGINT'); await Bun.sleep(20); }
      return '';
    },
  });
  Object.assign(maintenanceCliOperations, {connection: async () => c.ssh, fetchSnapshot: async () => current,
    set: async () => ({on:true,domains:['web'],retryAfterSeconds:300})});
  const signals = onSignals(true);
  try {
    void maintenanceCommand(['server','maintenance','on','--ssh','operator@192.0.2.10','--apply']);
    await expect(signals.ended).rejects.toThrow();
  } finally { signals.off(); Object.assign(controlOperations, original); Object.assign(maintenanceCliOperations, saved); }
  expect(historyEntries(current.state).map(e => [e.action,e.ok])).toEqual([['server maintenance on',true]]);
  expect(locked).toBe(false);
});
