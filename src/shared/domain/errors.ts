export type ExitCode = 1 | 2 | 3 | 4 | 5;
export interface CliErrorOptions {
  hint?: string;
  exit?: ExitCode;
  retryable?: boolean;
  step?: string;
  details?: Record<string, unknown>;
}
export const reasonOf = (error: unknown) => error instanceof Error ? error.message : 'the step failed';
// An error a machine can act on. `message` and `hint` never carry a secret value.
export class CliError extends Error {
  constructor(readonly code: string, message: string, readonly options: CliErrorOptions = {}) {
    super(message);
    this.name = 'CliError';
  }
}
