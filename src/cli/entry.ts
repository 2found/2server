// The one place a command's result, error and exit code leave the process.
import { captureProse,emit,emitError,emitReported,setJson } from '../shared/cli/output';
import { asksHelp,asksVersion,checkCommand,commandLabel,helpCommands,helpLines,helpWords,listed } from './commands';
import { normalizeError } from './errors';
import { main } from './main';
import { registerEnv } from '../shared/infrastructure/redact';
import { halted,interrupted,onSignals } from '../shared/infrastructure/interrupt';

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
    } else return emit({command: 'help', data: {usage: lines, commands: listed(helpCommands(words))}, lines});
  } else {
    checkCommand(args);
    await main(args);
  }
  emitReported(label);
}

// True when a signal ended the command.
export async function runCli(argv: string[]): Promise<boolean> {
  // Secrets already in the environment reach Terraform and other tools without
  // passing through a place that registers them.
  registerEnv(process.env);
  const json = argv.includes('--json');
  const args = argv.filter(a => a !== '--json');
  const label = commandLabel(args);
  setJson(json);
  const restore = json ? captureProse() : undefined;
  const signals = onSignals(args.includes('--apply'));
  try {
    // After a signal the handler's report is the command's error, not what the stop broke.
    await Promise.race([dispatch(args, label).catch(error => interrupted() ? halted() : Promise.reject(error)), signals.ended]);
  } catch (error) {
    process.exitCode = emitError(label, normalizeError(error, args));
  } finally {
    restore?.();
    setJson(false);
    signals.off();
  }
  return interrupted();
}
