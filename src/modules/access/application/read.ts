// What a read-only connection can ask the server.
import type { Config } from '../../config/application/config';
import { withFindings,type DoctorReport } from '../../server/domain/doctor';
import { parseDoctor } from '../../server/infrastructure/doctor-probe';
import { logsSchema,podsSchema,stateSchema,type ReadRequest } from '../domain/protocol';
import { ask } from '../infrastructure/client';
import { programFiles } from '../infrastructure/program';

export async function readState(ssh: Config['ssh']) {
  return stateSchema.parse((await ask(ssh, {v: 1, op: 'state'})).data);
}

export async function readPods(ssh: Config['ssh'], name?: string) {
  return podsSchema.parse((await ask(ssh, {v: 1, op: 'pods', ...(name ? {name} : {})})).data).rows;
}

export async function readLogs(ssh: Config['ssh'], target: {app: string} | {pod: string}, tail: number, since?: string) {
  const request: ReadRequest = {v: 1, op: 'logs', tail, ...target, ...(since ? {since} : {})};
  return logsSchema.parse((await ask(ssh, request)).data);
}

export async function readDoctor(ssh: Config['ssh']): Promise<DoctorReport> {
  const {data, digest} = await ask(ssh, {v: 1, op: 'doctor'});
  const report = parseDoctor(JSON.stringify(data));
  return digest === (await programFiles()).digest ? report : withFindings(report, [{
    id: 'access-outdated', severity: 'warning', subject: 'two-read',
    summary: 'the read-only program on the server is not the one this CLI ships',
    fix: '2srv server access refresh --apply, with an operator connection',
  }]);
}
