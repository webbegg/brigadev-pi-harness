// How a subagent child process is launched: argv, environment, and stdio.
// One pure function for every launch, so the no-prompt rule is stated in one
// place: a child never asks for permission and hangs. It runs Pi's JSON event
// stream mode (`--mode json --no-session`; docs/json.md, docs/cli.md): the task is
// the message, stdin is not connected, and Pi exits after the run, so nothing can
// wait for a person. The guard extension (which denies instead of confirming for
// children) and the evidence extension load with it. `--no-skills` keeps Pi's skills
// list out of the child's system prompt (the task already names the skills it needs,
// by path); project context files (AGENTS.md) still load. Under the `brigadev` launcher, which loads this package with
// `-e` instead of settings, the child gets every manifest extension the same way, so it matches a plain `pi` child.

import { CHILD_ENV, EVIDENCE_EXTENSION_PATH, GUARD_EXTENSION_PATH, manifestExtensionPaths, STRUCTURED_OUTPUT_EXTENSION_PATH } from "./runtime.ts";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.ts";

export interface ChildLaunchInput {
	agent: { name: string; writer: boolean; tools?: string[]; outputSchema?: string };
	allowedEditSurfaces?: string[];
	route: { model?: string; thinking?: string };
	/** True when the agent declares an output schema and it loaded; adds the structured output extension and tool. */
	structured?: boolean;
	/** Canonical working directory (one spelling of it, for PWD and the project root). */
	cwd: string;
	/** Temp file holding the agent's system prompt, when it has one. */
	systemPromptPath?: string;
	/** The task: the message of the run, passed after `--` so it can start with a dash. */
	taskText: string;
	parentEnv: NodeJS.ProcessEnv;
}

export interface ChildLaunch {
	args: string[];
	env: NodeJS.ProcessEnv;
	stdio: ["ignore", "pipe", "pipe"];
}

/**
 * Environment variables a child never inherits: anything named for an MCP server (`T3_MCP_URL`, `T3_MCP_BEARER_TOKEN`,
 * `GITHUB_MCP_TOKEN`). They are the parent's credentials for servers whose tools the guard gates by name in the parent; a
 * child holding them could call the server from bash (`curl`) past every gate. Children get no MCP tools of their own.
 */
export const isMcpCredentialVar = (name: string): boolean => /(?:^|_)MCP(?:_|$)/i.test(name);

export function childLaunch(input: ChildLaunchInput): ChildLaunch {
	const { agent, route } = input;
	const structured = Boolean(input.structured && agent.outputSchema);

	// Guard and evidence first; under the launcher, the rest of the manifest too (one -e per file, never the package folder,
	// which would bring its skills past --no-skills).
	const first = [GUARD_EXTENSION_PATH, EVIDENCE_EXTENSION_PATH];
	const extensions = input.parentEnv[CHILD_ENV.LAUNCHER_PACKAGE] ? [...first, ...manifestExtensionPaths().filter((p) => !first.includes(p))] : first;
	const args = ["--mode", "json", "--no-session", "--no-skills", ...extensions.flatMap((p) => ["-e", p])];
	if (structured) args.push("-e", STRUCTURED_OUTPUT_EXTENSION_PATH);
	if (route.model) args.push("--model", route.model);
	if (route.thinking) args.push("--thinking", route.thinking);
	if (agent.tools?.length) args.push("--tools", [...agent.tools, ...(structured ? [STRUCTURED_OUTPUT_TOOL] : [])].join(","));
	if (input.systemPromptPath) args.push("--append-system-prompt", input.systemPromptPath);
	args.push("--", input.taskText);

	const env: NodeJS.ProcessEnv = {
		...input.parentEnv,
		PWD: input.cwd,
		[CHILD_ENV.CHILD]: "1",
		[CHILD_ENV.AGENT]: agent.name,
		[CHILD_ENV.PROJECT_ROOT]: input.cwd,
		[CHILD_ENV.READ_ONLY]: agent.writer ? "0" : "1",
	};
	for (const name of Object.keys(env)) if (isMcpCredentialVar(name)) delete env[name];
	if (agent.writer && input.allowedEditSurfaces) env[CHILD_ENV.ALLOWED_SURFACES] = JSON.stringify(input.allowedEditSurfaces);
	else delete env[CHILD_ENV.ALLOWED_SURFACES];
	if (structured && agent.outputSchema) env[CHILD_ENV.OUTPUT_SCHEMA] = agent.outputSchema;
	else delete env[CHILD_ENV.OUTPUT_SCHEMA];

	return { args, env, stdio: ["ignore", "pipe", "pipe"] };
}
