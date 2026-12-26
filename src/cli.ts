#!/usr/bin/env bun
import { runCli } from "./cli/entry";

// After a signal the command's own flow is left where it stood.
if (await runCli(process.argv.slice(2))) process.exit(process.exitCode);
