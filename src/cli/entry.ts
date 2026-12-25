// The one place a command's result, error and exit code leave the process.
import { captureProse,emit,emitError,emitReported,setJson } from '../shared/cli/output';
import { asksHelp,asksVersion,checkCommand,commandLabel,helpLines,helpWords } from './commands';
import { normalizeError } from './errors';
import { main } from './main';
import { registerSecrets,secretName } from '../shared/infrastructure/redact';

export async function version(): Promise<string> {
  return (await Bun.file(new URL('../../package.json', import.meta.url)).json()).version;
}

async function dispatch(args: string[], label: string) {
  if (asksVersion(args)) {
    const found = await version();
    return emit({command: 'version', data: {version: found}, lines: [found]});
  }
  if (asksHelp(args)) {
    const words = helpWords(args);
    const lines = helpLines(words);
    // `--help` alone, or after something that is no command.
    if (!lines) {
      if (words.length) checkCommand(words);
      await main([]);
    } else return emit({command: 'help', data: {usage: lines}, lines});
  } else {
    checkCommand(args);
    await main(args);
  }
  emitReported(label);
}

// Secrets already in the environment reach Terraform and other tools without
// passing through a place that registers them.
const secretEnv = () => Object.entries(process.env)
  .flatMap(([name, value]) => value && secretName.test(name) && !/(_FILE|_PATH|_DIR|_SOCK|_WAIT)$/.test(name) ? [value] : []);

export async function runCli(argv: string[]): Promise<void> {
  registerSecrets(secretEnv());
  const json = argv.includes('--json');
  const args = argv.filter(a => a !== '--json');
  const label = commandLabel(args);
  setJson(json);
  const restore = json ? captureProse() : undefined;
  try {
    await dispatch(args, label);
  } catch (error) {
    process.exitCode = emitError(label, normalizeError(error, args));
  } finally {
    restore?.();
    setJson(false);
  }
}
