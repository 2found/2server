// The stable error codes and the exit code of each. Adding one is compatible,
// renaming one is breaking: see docs/cli-contract.md.
import { CliError,type CliErrorOptions,type ExitCode } from './errors';

export const exitCodes = {
  E_FAILED: 1, E_ROLLOUT_UNHEALTHY: 1, E_IMAGE_PULL: 1, E_DNS_VERIFY: 1, E_LINK_DOWN: 1, E_TERRAFORM: 1, E_BACKUP: 1, E_INTERRUPTED: 1,
  E_USAGE: 2, E_UNKNOWN_COMMAND: 2, E_UNKNOWN_TEMPLATE: 2, E_INVALID_FILE: 2, E_MISSING_SECRET: 2, E_UNKNOWN_NODE: 2, E_NOT_EXPOSED: 2,
  E_LOCKED: 3, E_SERVER_CHANGED: 3, E_SERVER_MOVED: 3, E_CLI_TOO_OLD: 3, E_MOVE_BLOCKED: 3, E_MOVE_OPENED: 3, E_LAST_REPLICA: 3,
  E_NODE_IN_USE: 3, E_DNS_NOT_OWNED: 3, E_CONFIRM: 3, E_PLAN_CHANGED: 3,
  E_SSH_UNREACHABLE: 4, E_SSH_AUTH: 4, E_SSH_HOST_KEY: 4, E_SUDO: 4, E_READ_ONLY: 4, E_CLOUD_AUTH: 4, E_CLOUDFLARE_AUTH: 4, E_NODE_UNREACHABLE: 4, E_NOT_CONNECTED: 4,
  E_MOVE_INCOMPLETE: 5, E_STATE_SAVE: 5, E_PARTIAL: 5,
} as const satisfies Record<string, ExitCode>;
export type Code = keyof typeof exitCodes;

export function coded(code: Code, message: string, options: CliErrorOptions = {}): CliError {
  return new CliError(code, message, {exit: exitCodes[code], ...options});
}
export const usageError = (message: string, hint?: string) => coded('E_USAGE', message, hint ? {hint} : {});

// Names within two edits of `word`, nearest first.
export function closest(word: string, names: Iterable<string>): string[] {
  const distance = (a: string, b: string) => {
    let row = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      row = next;
    }
    return row[b.length]!;
  };
  return [...new Set(names)].map(name => ({name, edits: distance(word, name)}))
    .filter(x => x.edits <= 2 && x.edits < word.length).sort((a, b) => a.edits - b.edits || a.name.localeCompare(b.name)).map(x => x.name);
}
export const didYouMean = (word: string, names: Iterable<string>) => {
  const found = closest(word, names);
  return found.length ? `${word}. Did you mean: ${found.slice(0, 3).join(', ')}?` : `${word}.`;
};
