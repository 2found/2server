import { quote } from '../../../../../shared/infrastructure/process';
import type { Config } from '../../../../config/application/config';
import { instanceName } from '../../../domain/instance';
import type { MoveUnit } from '../../../domain/move';
import { hostCode,identity } from './deploy';

// Soot's store is never copied while it runs, and it stops and starts only
// through host.py, which joins the owner process and checks what it mounts.
export function sootMove(c: Config): {unit: MoveUnit; blockers: []} {
  const i = identity(c);
  const host = (action: string) => `out=$(printf '%s' ${quote(JSON.stringify({...i, action}))} | python3 -c ${quote(hostCode)})
if printf '%s' "$out" | jq -e 'has("host_error")' >/dev/null; then echo "Soot host refused: $(printf '%s' "$out" | jq -r .host_error)" >&2; exit 1; fi`;
  return {blockers: [], unit: {
    name: instanceName(c, 'soot'), kind: 'template', start: 'after-open', paths: [i.root, i.data], volumes: [], timers: [], images: [],
    scripts: {
      // A warm pass may have copied a half-written store, and writes through a
      // memory map need not move mtime. Touching every file after the runtime
      // has exited makes the final pass copy them all again.
      stop: `${host('move-stop')}\nfind ${quote(i.data)} -xdev -type f -exec touch -c {} +`,
      resume: host('move-start'),
      start: host('move-start'),
      verify: host('move-verify'),
    },
  }};
}
