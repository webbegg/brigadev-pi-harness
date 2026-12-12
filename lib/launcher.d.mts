// Types for lib/launcher.mjs (plain JavaScript, so a global install can run it from node_modules). Keep in step with it.
import type * as nodeFs from "node:fs";

export declare const LAUNCHER_PACKAGE_ENV: "BRIGADEV_LAUNCHER_PACKAGE";
export declare const PI_SUBCOMMANDS: readonly string[];

export interface LauncherDeps {
	env: NodeJS.ProcessEnv;
	cwd: string;
	homedir: string;
	/** The node executable, used to run an adjacent Pi package's cli.js. */
	execPath: string;
	/** This package's root folder: what `-e` loads. */
	packageRoot: string;
	fs: Pick<typeof nodeFs, "existsSync" | "readFileSync" | "writeFileSync" | "mkdirSync" | "chmodSync" | "renameSync" | "rmSync" | "rmdirSync" | "accessSync" | "statSync">;
}

export interface LauncherFlags {
	link: boolean;
	isolated: boolean;
	home: string | undefined;
	help: boolean;
}

export interface ParsedArgs {
	flags: LauncherFlags;
	help?: boolean;
	home?: { value: string | undefined };
	passthrough: string[];
	piSubcommand?: string;
	noApprove?: boolean;
}

export interface Home {
	mode: "link" | "isolated" | "path";
	dir: string;
}

export type LauncherResult =
	| { kind: "exit"; code: number; stdout: string; stderr: string }
	| { kind: "spawn"; command: string; args: string[]; env: NodeJS.ProcessEnv; stderr: string };

export declare function brigadevHome(env: NodeJS.ProcessEnv, homedir: string): string;
export declare function parseArgs(argv: readonly string[]): ParsedArgs;
export declare function resolveHome(flags: Partial<LauncherFlags>, config: { home?: string }, deps: LauncherDeps, paths: { root: string; config: string; isolated: string }): Home;
export declare function resolvePi(deps: LauncherDeps): { command: string; args: string[] };
export declare function findDeclaration(homeDir: string, parsed: ParsedArgs, deps: LauncherDeps): "home" | "project" | undefined;
export declare function run(argv: readonly string[], deps: LauncherDeps): LauncherResult;
