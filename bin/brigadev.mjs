#!/usr/bin/env node
// The `brigadev` command: thin process glue around lib/launcher.mjs, which decides everything (home, Pi, argv, env).
// This file only spawns Pi with inherited stdio, forwards SIGTERM and SIGHUP, and exits with Pi's code (128 + n when Pi
// dies by a signal). SIGINT is ignored here: Ctrl-C already reaches Pi through the terminal's process group, and a
// forwarded copy would count as Pi's second Ctrl-C (force exit).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { constants, homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../lib/launcher.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = run(process.argv.slice(2), { env: process.env, cwd: process.cwd(), homedir: homedir(), execPath: process.execPath, packageRoot, fs });

if (result.stderr) process.stderr.write(result.stderr);
if (result.kind === "exit") {
	if (result.stdout) process.stdout.write(result.stdout);
	process.exit(result.code);
}

const child = spawn(result.command, result.args, { env: result.env, stdio: "inherit" });
process.on("SIGINT", () => {});
for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
	process.stderr.write(`brigadev: could not start Pi (${result.command}): ${error.message}\n`);
	process.exit(1);
});
child.on("exit", (code, signal) => {
	process.exit(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1));
});
