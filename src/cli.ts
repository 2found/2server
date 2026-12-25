#!/usr/bin/env bun
import { runCli } from "./cli/entry";

await runCli(process.argv.slice(2));
