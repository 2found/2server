#!/usr/bin/env bun
import { commandLabel,main } from "./cli/main";
import { emitError } from "./shared/cli/output";

main().catch((e) => {
  process.exitCode = emitError(commandLabel(process.argv.slice(2)), e);
});
