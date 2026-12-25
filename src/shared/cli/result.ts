// A command returns what it did; the entry point prints `lines`, or `data` with --json.
export interface CommandResult {
  command: string;
  server?: string;
  data: unknown;
  warnings?: string[];
  lines: string[];
}
