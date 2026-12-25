// The real CLI with the public internet replaced: Cloudflare's API is a file, and
// a public HTTPS request is made by a container at the address the file's record
// holds. Run as `bun move-cli.ts ARGS`, like src/cli.ts.
//   MOVE_DNS      JSON list of records: the Cloudflare zone example.test
//   MOVE_CLIENT   container on the hosts' network that asks them as a visitor would
//   MOVE_DNS_FAIL holds an address: while the file exists visitors still reach that one
//   MOVE_KILL     STEP:OPERATION:before|during|after, SIGKILL to this process there.
//                 STEP is a move step, `rollback` or `finish`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { switchOperations } from '../../../src/modules/domains/application/switch';
import { moveOperations } from '../../../src/modules/move/application/operations';
import { stepRunners } from '../../../src/modules/move/application/steps';
import type { MoveStep } from '../../../src/modules/move/domain/journal';

export interface DnsRecord { id: string; name: string; type: string; content: string; comment?: string }
const records = (): DnsRecord[] => JSON.parse(readFileSync(process.env.MOVE_DNS!, 'utf8'));
const reply = (result: unknown) => Response.json({ success: true, result });

function cloudflare(url: URL, init?: RequestInit): Response {
  if (new Headers(init?.headers).get('authorization') !== 'Bearer fake-cloudflare-token') return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 401 });
  const path = url.pathname.replace('/client/v4', ''), method = init?.method ?? 'GET';
  if (method === 'GET' && path === '/zones') return reply([{ id: 'zone1', name: 'example.test', status: 'active' }]);
  if (method === 'GET' && path === '/zones/zone1/dns_records') {
    const size = Number(url.searchParams.get('per_page')), page = Number(url.searchParams.get('page'));
    return reply(records().slice((page - 1) * size, page * size));
  }
  if (method === 'POST' && path === '/zones/zone1/dns_records/batch') {
    const { patches } = JSON.parse(String(init!.body)) as { patches: { id: string; content: string }[] }, rows = records();
    for (const patch of patches) rows.find(r => r.id === patch.id)!.content = patch.content;
    writeFileSync(process.env.MOVE_DNS!, JSON.stringify(rows));
    return reply({});
  }
  throw new Error(`the fake Cloudflare has no ${method} ${path}`);
}

async function visit(url: URL): Promise<Response> {
  const stale = process.env.MOVE_DNS_FAIL;
  const address = stale && existsSync(stale) ? readFileSync(stale, 'utf8') : records().find(r => r.type === 'A' && r.name === url.hostname)?.content;
  if (!address) throw new Error('no such host');
  const p = Bun.spawn(['docker', 'exec', process.env.MOVE_CLIENT!, 'curl', '-sk', '--max-time', '10', '-o', '/dev/null', '-D', '-',
    '--resolve', `${url.hostname}:443:${address}`, url.href], { stdout: 'pipe', stderr: 'ignore' });
  const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  const [status = '', ...lines] = out.replaceAll('\r', '').trim().split('\n');
  const code = Number(status.split(' ')[1]);
  if (!code) throw new Error('unreachable');
  return new Response(null, { status: code, headers: lines.map(l => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()] as [string, string]) });
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === 'api.cloudflare.com') return cloudflare(url, init);
  if (url.hostname.endsWith('.example.test')) return visit(url);
  throw new Error('no public network in this test');
}) as typeof fetch;
// Three minutes of polling a switch that will not happen prove no more than a few tries.
if (process.env.MOVE_DNS_FAIL && existsSync(process.env.MOVE_DNS_FAIL)) {
  const now = Date.now, began = now();
  switchOperations.sleep = async ms => { await Bun.sleep(ms / 4); Date.now = () => now() + (now() - began) * 20; };
}

// The kill switch: as abrupt as a closed laptop, with no cleanup of any kind.
const [step, operation, when] = (process.env.MOVE_KILL ?? '').split(':');
if (step) {
  const command = process.argv[4];
  let current = command === 'rollback' || command === 'finish' ? command : '';
  for (const name of Object.keys(stepRunners) as MoveStep[]) {
    const run = stepRunners[name];
    stepRunners[name] = m => { current = name; return run(m); };
  }
  const ops = moveOperations as unknown as Record<string, (...args: any[]) => any>;
  const real = ops[operation!];
  if (!real || !(step in stepRunners || step === 'rollback' || step === 'finish') || !['before', 'during', 'after'].includes(when!)) throw new Error('Unknown MOVE_KILL');
  const die = async (at: string) => {
    if (current !== step || when !== at) return;
    console.error(`killed ${process.env.MOVE_KILL}`);
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  };
  ops[operation!] = async (...args: any[]) => {
    await die('before');
    const running = real(...args);
    // Long enough for the script to reach the VM and start; it goes on there alone.
    if (when === 'during' && current === step) { await Bun.sleep(1500); await die('during'); }
    const result = await running;
    await die('after');
    return result;
  };
}

await import('../../../src/cli');
