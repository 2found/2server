// What `server access` installs on the VM, and the digest that says which
// release of it is installed.
import { createHash } from 'node:crypto';
import { extensionDoctorChecks } from '../../extensions/application/contributions';
import { doctorSource } from '../../server/infrastructure/doctor-probe';

const source = (file: string) => Bun.file(new URL(file, import.meta.url)).text();

export async function programFiles(): Promise<{program: string; doctor: string; digest: string}> {
  // One file on the VM: `python3 -I` imports nothing from its folder.
  const program = `${await source('./redact.py')}\n${await source('./read.py')}`;
  const doctor = `${doctorSource(extensionDoctorChecks())}\nprint(json.dumps(probe()))\n`;
  return {program, doctor, digest: createHash('sha256').update(program).update('\0').update(doctor).digest('hex')};
}

export const installerSource = () => source('./install.py');

// For the operator's doctor: an installed program from another release.
export function accessCheck(digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid access digest');
  return `
@check('read-access')
def read_access(ctx):
    if not any(name.endswith('.pub') for name in listing(ROOT + '/access/keys')):
        return False
    with open(ROOT + '/access/digest') as handle:
        installed = handle.read().strip()
    if installed != '${digest}':
        ctx.finding('access-outdated', 'warning', 'two-read', 'the read-only program on the server is not the one this CLI ships',
                    '2srv server access refresh --apply')
`;
}
