// `2srv doctor` on the VM side: one connection, no lock, nothing written.
import { coded } from '../../../shared/domain/codes';
import { CommandError } from '../../../shared/infrastructure/process';
import type { Config } from '../../config/application/config';
import { fetchSnapshot } from '../../control/application/snapshot';
import { extensionDoctorChecks } from '../../extensions/application/contributions';
import type { DoctorReport } from '../domain/doctor';
import { doctorScript, parseDoctor } from '../infrastructure/doctor-probe';
import { ownerGuard } from './harden';

type Remote = (c: Config, script: string) => Promise<string>;

const MOVED = 'TWO_SERVER_MOVED';
// Far above the probe's slowest parts together (the host audit alone may take
// 150 s). `timeout` ends the whole process group, so nothing stays on the VM.
export const DOCTOR_VM_SECONDS = 360;

export async function diagnose(c: Config, remote: Remote, checks: string[] = extensionDoctorChecks()): Promise<DoctorReport> {
  let raw: string;
  try {
    // doctorScript is one python3 command with a heredoc, so `timeout` can lead it.
    raw = await remote(c, `${ownerGuard()}
case "$(cat /opt/2server/edge/owner)" in *:moved) echo ${MOVED}; exit 0;; esac
timeout -k 10 ${DOCTOR_VM_SECONDS} ${doctorScript(checks)}`);
  } catch (error) {
    if (error instanceof CommandError && [124, 137].includes(error.exitCode))
      throw coded('E_FAILED', `The check did not finish on the VM within ${DOCTOR_VM_SECONDS / 60} minutes`,
        {retryable: true, hint: 'Docker or a disk may be stuck; see 2srv logs vm NAME'});
    throw error;
  }
  if (raw.trim() === MOVED) {
    // The tombstone names the new address; reading it raises E_SERVER_MOVED.
    await fetchSnapshot(c);
    throw coded('E_SERVER_MOVED', 'This VM is marked as moved and no longer runs the server', {hint: '2srv server move status'});
  }
  return parseDoctor(raw);
}
