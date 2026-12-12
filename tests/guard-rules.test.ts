import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import type { BranchFacts } from "../lib/commit-branch.ts";
import { canonicalPath } from "../lib/paths.ts";
import { bashWritesEvidence, checkSecureDir, decideBashCommand, decideFileAccess, isGitConfigOrHooksPath, isProtectedPath, runYoloDirCommand, secureYoloDirs, shellCallOf, spellBlanks, tempRoots, trustedTempRoots, type FileAccessInput } from "../lib/guard-rules.ts";
import { PERMISSION_MODE } from "../lib/permission-policy.ts";
import type { BrigadevSettings } from "../lib/runtime.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";

const PUSH_TITLE = "brigadev · Needs your permission: push commits to the remote";
const OUTSIDE_TITLE = "brigadev · Needs your permission: change files outside the project";

describe("file access decision", () => {
	let scratch: string;
	let project: string;
	let home: string;
	let docs: string;

	before(() => {
		scratch = realpathSync(mkdtempSync(join(tmpdir(), "guard-rules-")));
		project = join(scratch, "project");
		home = join(scratch, "home");
		docs = join(home, "repo-docs");
		mkdirSync(project, { recursive: true });
		mkdirSync(join(docs, "tasks"), { recursive: true });
		mkdirSync(join(home, "other-repo"), { recursive: true });
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	const input = (overrides: Partial<FileAccessInput> & { absolutePath: string }): FileAccessInput => ({
		isChild: false,
		projectRoot: project,
		docsDir: docs,
		sensitive: false,
		readOnly: false,
		surfaces: undefined,
		...overrides,
	});

	it("lets the parent write into the repo docs folder without asking", () => {
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(docs, "tasks", "x.md") })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(docs, "reviews", "new", "r.md") })), { action: "allow" });
	});

	it("asks for a dangling symlink in the docs folder that points outside", () => {
		const link = join(docs, "tasks", "dangling.md");
		symlinkSync(join(home, "other-repo", "missing.md"), link);
		assert.equal(decideFileAccess(input({ absolutePath: canonicalPath(link) })).action, "ask");
	});

	it("blocks a subagent writing there, even a writer with surfaces", () => {
		const path = join(docs, "tasks", "x.md");
		for (const overrides of [{}, { surfaces: ["tasks"] }, { readOnly: true }]) {
			const decision = decideFileAccess(input({ absolutePath: path, isChild: true, ...overrides }));
			assert.equal(decision.action, "block");
			assert.match("reason" in decision ? decision.reason : "", /outside the project root/);
		}
	});

	it("asks for a write elsewhere outside the project, naming the directory", () => {
		const path = join(home, "other-repo", "x");
		assert.deepEqual(decideFileAccess(input({ absolutePath: path })), { action: "ask", kind: "outside", target: join(home, "other-repo") });
		assert.equal(decideFileAccess(input({ absolutePath: join(scratch, "elsewhere.txt") })).action, "ask");
	});

	it("lets the parent write inside a trusted directory (temp dir, secure-yolo folder) without asking", () => {
		const trusted = [join(home, "other-repo")];
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(home, "other-repo", "x"), trustedDirs: trusted })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(home, "other-repo", "deep", "y"), trustedDirs: trusted })), { action: "allow" });
		// A sibling sharing the name prefix is not inside it.
		assert.equal(decideFileAccess(input({ absolutePath: join(home, "other-repo-evil", "x"), trustedDirs: trusted })).action, "ask");
		// A sensitive file still asks first.
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(home, "other-repo", ".env"), sensitive: true, trustedDirs: trusted })), { action: "ask", kind: "sensitive", then: { action: "allow" } });
	});

	it("still blocks a subagent writing inside a trusted directory", () => {
		assert.equal(decideFileAccess(input({ absolutePath: join(home, "other-repo", "x"), isChild: true, trustedDirs: [join(home, "other-repo")] })).action, "block");
	});

	it("blocks a subagent writing outside the project", () => {
		assert.equal(decideFileAccess(input({ absolutePath: join(home, "other-repo", "x"), isChild: true })).action, "block");
	});

	it("does not treat a sibling that shares the docs folder's name prefix as docs", () => {
		assert.equal(decideFileAccess(input({ absolutePath: `${docs}-evil/x.md` })).action, "ask");
	});

	it("still asks for a sensitive path inside the docs folder, then applies the docs rule", () => {
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(docs, ".env"), sensitive: true })), { action: "ask", kind: "sensitive", then: { action: "allow" } });
	});

	it("asks for a sensitive path outside the project, then still asks for the write", () => {
		const path = join(home, "other-repo", ".env");
		assert.deepEqual(decideFileAccess(input({ absolutePath: path, sensitive: true })), { action: "ask", kind: "sensitive", then: { action: "ask", kind: "outside", target: join(home, "other-repo") } });
	});

	it("blocks a sensitive path for a subagent, read or write, inside or outside", () => {
		for (const absolutePath of [join(docs, ".env"), join(project, ".env")]) {
			for (const isWrite of [true, false]) {
				const decision = decideFileAccess(input({ absolutePath, sensitive: true, isChild: true, isWrite }));
				assert.equal(decision.action, "block");
				assert.match("reason" in decision ? decision.reason : "", /may hold secrets/);
			}
		}
	});

	it("allows reads of anything not sensitive, and asks for sensitive reads", () => {
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(home, "other-repo", "x"), isWrite: false })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(home, "other-repo", "x"), isWrite: false, isChild: true })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(home, ".ssh", "id_rsa"), sensitive: true, isWrite: false })), { action: "ask", kind: "sensitive", then: { action: "allow" } });
	});

	it("allows the parent to write inside the project", () => {
		assert.deepEqual(decideFileAccess(input({ absolutePath: join(project, "src", "a.ts") })), { action: "allow" });
	});

	it("applies read-only and edit surfaces to a subagent inside the project", () => {
		const path = join(project, "src", "a.ts");
		const readOnly = decideFileAccess(input({ absolutePath: path, isChild: true, readOnly: true, agent: "brigadev-explore" }));
		assert.deepEqual(readOnly, { action: "block", reason: "Blocked by brigadev guard: brigadev-explore is read-only." });
		assert.deepEqual(decideFileAccess(input({ absolutePath: path, isChild: true, readOnly: true })), { action: "block", reason: "Blocked by brigadev guard: this agent is read-only." });

		assert.deepEqual(decideFileAccess(input({ absolutePath: path, isChild: true, surfaces: ["src"] })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: path, isChild: true })), { action: "allow" });
		const outside = decideFileAccess(input({ absolutePath: join(project, "lib", "b.ts"), isChild: true, surfaces: ["src"] }));
		assert.equal(outside.action, "block");
		assert.match("reason" in outside ? outside.reason : "", /lib\/b\.ts is outside the allowed edit surfaces \(src\)/);
	});

	it("resolves the docs folder only when a parent write lands outside the project", () => {
		let reads = 0;
		const docsDir = () => {
			reads++;
			return docs;
		};
		decideFileAccess(input({ absolutePath: join(project, "a.ts"), docsDir }));
		decideFileAccess(input({ absolutePath: join(home, "other-repo", "x"), isChild: true, docsDir }));
		decideFileAccess(input({ absolutePath: join(home, "x"), isWrite: false, docsDir }));
		assert.equal(reads, 0);
		decideFileAccess(input({ absolutePath: join(docs, "tasks", "x.md"), docsDir }));
		assert.equal(reads, 1);
	});
});

describe("bash decision", () => {
	const FEATURE: BranchFacts = { currentBranch: "feat/x", defaultBranch: "main", protectedBranches: ["main"] };

	async function decide(command: string, options: { cwd?: string; isChild?: boolean; mode?: "normal" | "yolo"; facts?: BranchFacts } = {}) {
		const cwds: string[] = [];
		const decision = await decideBashCommand({
			command,
			mode: options.mode ?? PERMISSION_MODE.NORMAL,
			isChild: options.isChild ?? false,
			cwd: options.cwd ?? "/work/session",
			readFacts: async (cwd) => {
				cwds.push(cwd);
				return options.facts ?? FEATURE;
			},
		});
		return { action: decision.action, cwds };
	}

	it("reads the branch facts at the session cwd", async () => {
		const result = await decide("git commit -m x", { cwd: "/work/session/sub" });
		assert.deepEqual(result, { action: "allow", cwds: ["/work/session/sub"] });
	});

	it("asks on a protected branch", async () => {
		assert.equal((await decide("git commit -m x", { facts: { currentBranch: "main", defaultBranch: "trunk", protectedBranches: ["trunk", "main"] } })).action, "confirm");
	});

	it("reads nothing for commands that are not a plain commit", async () => {
		assert.deepEqual(await decide("npm test"), { action: "allow", cwds: [] });
		assert.deepEqual(await decide("cd ../x && git commit -m x"), { action: "confirm", cwds: [] });
		assert.deepEqual(await decide("{ cd /x; git commit -m y; }"), { action: "confirm", cwds: [] });
	});

	it("a commit that runs in another repository (bg_start cwd) is not a branch-rule candidate, as `cd x && git commit`", async () => {
		const elsewhere = await decideBashCommand({ command: "git commit -m x", mode: PERMISSION_MODE.NORMAL, isChild: false, cwd: "/work/other", elsewhere: true, readFacts: async () => FEATURE });
		assert.equal(elsewhere.action, "confirm");
		const here = await decideBashCommand({ command: "git commit -m x", mode: PERMISSION_MODE.NORMAL, isChild: false, cwd: "/work/session", elsewhere: false, readFacts: async () => FEATURE });
		assert.equal(here.action, "allow");
	});

	it("keeps the subagent and yolo rules", async () => {
		assert.deepEqual(await decide("git commit -m x", { isChild: true }), { action: "block", cwds: [] });
		assert.deepEqual(await decide("git commit -m x", { mode: "yolo" }), { action: "allow", cwds: [] });
		assert.deepEqual(await decide("git push", { mode: "normal" }), { action: "confirm", cwds: [] });
	});
});

describe("evidence log protection", () => {
	const docs = "/h/.brigadev/repo";
	const evidence = `${docs}/evidence`;
	/** `core` run through `depth` nested `bash -c "…"` script strings, escaped as bash reads them. */
	const nestShells = (depth: number, core: string) => Array.from({ length: depth }).reduce<string>((inner) => `bash -c "${inner.replace(/[\\"$`]/g, (ch) => `\\${ch}`)}"`, core);
	const input = (overrides: Partial<FileAccessInput> & { absolutePath: string }): FileAccessInput => ({ isChild: false, projectRoot: "/work/project", docsDir: docs, sensitive: false, readOnly: false, surfaces: undefined, ...overrides });

	it("blocks write and edit tool calls into the evidence folder and its children", () => {
		for (const absolutePath of [evidence, `${evidence}/feat-x.jsonl`, `${evidence}/sub/new.jsonl`]) {
			const decision = decideFileAccess(input({ absolutePath }));
			assert.equal(decision.action, "block", absolutePath);
			assert.match("reason" in decision ? decision.reason : "", /evidence/);
		}
	});

	it("blocks it for a subagent and for a sensitive-looking name too", () => {
		assert.equal(decideFileAccess(input({ absolutePath: `${evidence}/x.jsonl`, isChild: true })).action, "block");
		assert.equal(decideFileAccess(input({ absolutePath: `${evidence}/.env`, sensitive: true })).action, "block");
	});

	it("still lets the parent read the evidence and write the other harness documents", () => {
		assert.deepEqual(decideFileAccess(input({ absolutePath: `${evidence}/feat-x.jsonl`, isWrite: false })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: `${docs}/tasks/x.md` })), { action: "allow" });
		assert.deepEqual(decideFileAccess(input({ absolutePath: `${docs}/reviews/evidence-notes.md` })), { action: "allow" });
	});

	it("does not treat a sibling folder or a project folder named evidence as the log", () => {
		assert.equal(decideFileAccess(input({ absolutePath: `${docs}/evidence-old/x.jsonl` })).action, "allow");
		assert.deepEqual(decideFileAccess(input({ absolutePath: "/work/project/evidence/a.ts" })), { action: "allow" });
	});

	const dirs = [evidence];

	it("blocks a bash command that writes to the evidence path", () => {
		for (const command of [
			`echo '{}' >> ${evidence}/feat-x.jsonl`,
			`echo '{}' > ~/.brigadev/repo/evidence/feat-x.jsonl`,
			`echo x >> $HOME/.brigadev/repo/evidence/b.jsonl`,
			`printf x | tee ${evidence}/b.jsonl`,
			`cp /tmp/forged.jsonl ${evidence}/b.jsonl`,
			`rm ${evidence}/b.jsonl`,
			`sed -i '' s/fail/pass/ ${evidence}/b.jsonl`,
			`node -e "require('fs').appendFileSync('${evidence}/b.jsonl','x')"`,
			`: > "${evidence}/b.jsonl"`,
			// A write after a separator inside a backtick, or after a comment holding one (verify B1, B2 of the dynamic-name fix).
			`echo \`true; cp x ${evidence}/b.jsonl\``,
			`echo \`true | tee ${evidence}/b.jsonl\``,
			`echo \`(cp x ${evidence}/b.jsonl)\``,
			`true # \`\ncp x ${evidence}/b.jsonl`,
			`\`true\` cp x ${evidence}/b.jsonl`,
			// A write that only a substitution runs: a bare or quoted backtick, a quoted $(…), nested.
			`echo \`cp x ${evidence}/b.jsonl\``,
			`echo \`rm ${evidence}/b.jsonl\``,
			`echo "\`tee ${evidence}/b.jsonl < /tmp/f\`"`,
			`x="$(cp /tmp/f ${evidence}/b.jsonl)"`,
			`echo "$(echo \`mv /tmp/f ${evidence}/b.jsonl\`)"`,
			`echo \`cp x ~/.brigadev/repo/evidence/b.jsonl\``,
			`echo \`echo \\\`cp x ${evidence}/b.jsonl\\\`\``,
			// Deeper than four substitutions: counted as a write without reading it (fail closed).
			`echo "$(echo "$(echo "$(echo "$(echo "$(cat ${evidence}/b.jsonl)")")")")"`,
			// A script string a shell or eval runs, also behind a wrapper, xargs, or find -exec.
			`bash -c 'cp x ${evidence}/b.jsonl'`,
			`sh -c "rm ${evidence}/b.jsonl"`,
			`/bin/bash -lc 'mv /tmp/f ${evidence}/b.jsonl'`,
			`eval "cp x ${evidence}/b.jsonl"`,
			`eval 'tee ${evidence}/b.jsonl < /tmp/f'`,
			`sudo bash -c 'cp x ${evidence}/b.jsonl'`,
			`find /tmp -name f -exec sh -c 'cp "$1" ${evidence}/b.jsonl' _ {} \\;`,
			`echo /tmp/f | xargs -I{} sh -c 'cp {} ${evidence}/b.jsonl'`,
			`bash -c "bash -c 'cp x ${evidence}/b.jsonl'"`,
			`bash -c 'echo \`cp x ${evidence}/b.jsonl\`'`,
			// A shell that reads its program from stdin: not inspected, a write (fail closed).
			`echo 'cp x ${evidence}/b.jsonl' | bash`,
			`bash <<< 'cp x ${evidence}/b.jsonl'`,
			`bash <<EOF\ncp x ${evidence}/b.jsonl\nEOF`,
			`cat /tmp/s.sh | sh # ${evidence}`,
			`sh -s < /tmp/s.sh # ${evidence}`,
			// A redirection beside a stdin shell is not its script file (round 2, R3-001).
			`echo 'rm ${evidence}/b.jsonl' | bash 2>/dev/null`,
			`echo 'rm ${evidence}/b.jsonl' | bash 2> /tmp/log`,
			`echo 'rm ${evidence}/b.jsonl' | bash >> /tmp/log 2>&1`,
			`bash <&3 # ${evidence}`,
			// Two -c runners in one segment: the second script is read too.
			`find /tmp -exec sh -c 'cat "$1"' sh {} \\; -exec bash -c 'rm ${evidence}/b.jsonl' \\;`,
			`bash -o pipefail <<EOF\ncp x ${evidence}/b.jsonl\nEOF`,
			// Other -c runners and argument runners, also behind a wrapper (round 1, R1-002).
			`su root -c 'cp x ${evidence}/b.jsonl'`,
			`flock /tmp/l -c 'cp x ${evidence}/b.jsonl'`,
			`script -qc 'rm ${evidence}/b.jsonl' /dev/null`,
			`watch 'cp x ${evidence}/b.jsonl'`,
			`command eval "rm ${evidence}/b.jsonl"`,
			`exec bash -c 'rm ${evidence}/b.jsonl'`,
			`tcsh -c 'rm ${evidence}/b.jsonl'`,
			`bash -c -- 'rm ${evidence}/b.jsonl'`,
			`sudo -u root sh -c 'rm ${evidence}/b.jsonl'`,
			// Five script strings deep: counted as a write without reading it (fail closed; R3-001).
			nestShells(5, `cat ${evidence}/b.jsonl`),
			nestShells(4, `cp x ${evidence}/b.jsonl`),
			// Textual, like the bare spelling (`rm -rf build && cat …`): a write command in the script beside a named evidence path.
			`sh -c 'cd /tmp && rm -rf build' && cat ${evidence}/b.jsonl`,
			// A script with no blank: $IFS and a brace list split words, also outside a script string (script gaps, gap 1).
			`sh -c 'rm\${IFS}${evidence}/b.jsonl'`,
			`sh -c 'rm$IFS${evidence}/b.jsonl'`,
			`sh -c 'cp\${IFS%?}x\${IFS}${evidence}/b.jsonl'`,
			`sh -c '{rm,${evidence}/b.jsonl}'`,
			`eval 'rm\${IFS}${evidence}/b.jsonl'`,
			`rm\${IFS}${evidence}/b.jsonl`,
			`{cp,/tmp/f,${evidence}/b.jsonl}`,
			// Nested and adjacent brace lists (round 1, R1-001).
			`{cp,/tmp/f,{${evidence}/b.jsonl,/tmp/y}}`,
			`{r,r}{m,m} ${evidence}/b.jsonl`,
			`sh -c '{t,x}{ee,y} ${evidence}/b.jsonl'`,
			// A value option that swallows the command in one reading: the other reading still sees it (round 1, verify B1, B2).
			`env -S rm ${evidence}/b.jsonl`,
			`echo 'rm ${evidence}/b.jsonl' | timeout -- 5 bash`,
			// Each needs one reading of the wrapper's options (round 2, R3-001): the value reading (`nice -n 5`), the one-word one (`nice -n bash`).
			`echo 'rm ${evidence}/b.jsonl' | nice -n 5 bash`,
			`echo 'rm ${evidence}/b.jsonl' | nice -n bash`,
			`nice -n 5 watch 'cp x ${evidence}/b.jsonl'`,
			`nice -n watch 'cp x ${evidence}/b.jsonl'`,
			`echo 'rm ${evidence}/b.jsonl' | env -S 'sudo -u root bash'`,
			// A brace word too large to expand counts as a write, whatever it hides (round 2, R1-001).
			`{env,{A=1,B=1}${"{,}".repeat(11)},cp,/tmp/f,${evidence}/b.jsonl}`,
			`cat ${evidence}/b.jsonl ${"{a,b}".repeat(11)}`,
			`sh -c $'rm\\x20${evidence}/b.jsonl'`,
			`env -S 'rm ${evidence}/b.jsonl'`,
			`su root --command='rm ${evidence}/b.jsonl'`,
			// A stdin shell behind a wrapper option, and sudo or su running one with no command (gap 2).
			`echo 'rm ${evidence}/b.jsonl' | sudo -u root bash`,
			`echo 'rm ${evidence}/b.jsonl' | sudo -Eu root sh`,
			`echo 'rm ${evidence}/b.jsonl' | sudo --user root bash -s`,
			`echo 'rm ${evidence}/b.jsonl' | nice -n 5 bash`,
			`echo 'rm ${evidence}/b.jsonl' | sudo -s`,
			`echo 'rm ${evidence}/b.jsonl' | sudo -i`,
			`echo 'rm ${evidence}/b.jsonl' | su root`,
			`echo 'rm ${evidence}/b.jsonl' | sudo su -`,
			// xargs feeding a -c runner its script from stdin (gap 3).
			`echo 'rm ${evidence}/b.jsonl' | xargs sh -c`,
			`echo 'rm ${evidence}/b.jsonl' | xargs -0 bash -c`,
			`echo 'rm ${evidence}/b.jsonl' | xargs -I{} sh -c '{}'`,
			`echo 'rm ${evidence}/b.jsonl' | xargs -I % sh -c 'true; %'`,
			`echo 'rm ${evidence}/b.jsonl' | xargs -i sh -c 'x {}'`,
			`echo 'rm ${evidence}/b.jsonl' | xargs --replace=@ sh -c '@'`,
			// Accepted (fail closed): the replace string in a script is stdin text run as shell code, a file name too.
			`ls ${evidence} | xargs -I{} sh -c 'wc -l {}'`,
		]) {
			assert.equal(bashWritesEvidence(command, dirs), true, command);
		}
	});

	it("counts a program read from stdin by source, and a command whose name is dynamic, as a write (remaining gaps)", () => {
		for (const command of [
			// source or . of stdin or of a process substitution, and a shell whose script file is stdin.
			`source /dev/stdin <<< 'rm ${evidence}/b.jsonl'`,
			`echo 'rm ${evidence}/b.jsonl' | . /dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | source /dev/fd/0`,
			`echo 'rm ${evidence}/b.jsonl' | builtin source /proc/self/fd/0`,
			`. <(echo 'rm ${evidence}/b.jsonl')`,
			`source <(echo 'rm ${evidence}/b.jsonl')`,
			`echo 'rm ${evidence}/b.jsonl' | bash /dev/stdin`,
			`bash /dev/fd/0 <<< 'rm ${evidence}/b.jsonl'`,
			// A name that only holds a substitution or a variable may print the write command itself.
			`$CMD ${evidence}/b.jsonl`,
			`echo x | "$CMD" ${evidence}/b.jsonl`,
			`$(echo tee) ${evidence}/b.jsonl < /tmp/f`,
			`\`echo rm\` ${evidence}/b.jsonl`,
			`sudo $CMD ${evidence}/b.jsonl`,
			`X='rm ${evidence}/b.jsonl'; $X`,
			`X='rm ${evidence}/b.jsonl'; eval "$X"`,
			`echo 'rm ${evidence}/b.jsonl' | eval "$(cat)"`,
			`X='rm ${evidence}/b.jsonl'; sh -c "$X"`,
			// A backtick or ${…} holding a separator, quote, or blank-split default: the word after it may be the command.
			`\`true; true\` eval 'rm ${evidence}/b.jsonl'`,
			`\${X:-a b} ${evidence}/b.jsonl`,
			`\`echo "a"\` bash <<< 'rm ${evidence}/b.jsonl'`,
			// Round 1: a shell option with a value before the stdin file (B1), stdin as a script redirect (R3-001), path spellings of stdin.
			`echo 'rm ${evidence}/b.jsonl' | bash -o pipefail /dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | bash -euo pipefail /dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | bash +O extglob /dev/fd/0`,
			`echo 'rm ${evidence}/b.jsonl' | bash --rcfile x /dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | sh < /dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | sh 0</dev/fd/0`,
			`echo 'rm ${evidence}/b.jsonl' | source //dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | . /dev/./stdin`,
			`echo 'rm ${evidence}/b.jsonl' | source /proc/$$/fd/0`,
			`echo 'rm ${evidence}/b.jsonl' | source -- /dev/stdin`,
			// A quoted } inside a ${…} does not close it (B2); find -exec running a dynamic name (B4).
			`\${X:+'}'} eval 'cp x ${evidence}/b.jsonl'`,
			`echo 'cp x ${evidence}/b.jsonl' | \${X:+"}"} sh`,
			`find ${evidence}/ -exec $CMD {} \\;`,
			`find ${evidence} -execdir "$CMD" {} +`,
			// Round 2: a lone - before the stdin file (verify B1), option values with no file (R1-002), more fd 0 aliases (R1-003).
			`echo 'rm ${evidence}/b.jsonl' | bash - /dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | sh - /dev/fd/0`,
			`echo 'rm ${evidence}/b.jsonl' | bash -euo pipefail`,
			`echo 'rm ${evidence}/b.jsonl' | bash --rcfile x`,
			`echo 'rm ${evidence}/b.jsonl' | source /proc/self/task/1/fd/0`,
			// Text after a $(…) that completes the name (R1-001), and an input redirection before a dynamic name.
			`$(echo c)p /tmp/f ${evidence}/b.jsonl`,
			`$(echo /bin/r)m -f ${evidence}/b.jsonl`,
			`$(pwd)/$X ${evidence}/b.jsonl`,
			`< /dev/null $CMD ${evidence}/b.jsonl`,
			`<<<x \${X:-a b} ${evidence}/b.jsonl`,
			// Follow-ups: an expansion glued to the name's text (the name is partly dynamic).
			`\`a\`rm ${evidence}/b.jsonl`,
			`\`true; true\`rm ${evidence}/b.jsonl`,
			`\${X}m ${evidence}/b.jsonl`,
			`\${X:-a b}m ${evidence}/b.jsonl`,
			`$X.sh ${evidence}/b.jsonl`,
			`sudo \${X}p /tmp/f ${evidence}/b.jsonl`,
			// find -exec through a wrapper, a source or shell of a dynamic script file, stdin through /proc/<x>/root.
			`find ${evidence} -exec env $CMD {} \\;`,
			`find ${evidence} -exec sudo -u x "$CMD" {} +`,
			`source "$F" ${evidence}/b.jsonl`,
			`. \${F} # ${evidence}`,
			`bash $F ${evidence}/b.jsonl`,
			`sudo sh -e -o pipefail "$F" ${evidence}/b.jsonl`,
			`echo 'rm ${evidence}/b.jsonl' | bash /proc/self/root/dev/stdin`,
			`echo 'rm ${evidence}/b.jsonl' | source /proc/self/root/proc/self/fd/0`,
			`echo 'rm ${evidence}/b.jsonl' | . /proc/1/task/1/root/dev/fd/0`,
			// Round 1: a $NAME glued to a quoted or escaped name (verify B2), a second -exec, a .. after a root link (R1-002).
			`$X"rm" ${evidence}/b.jsonl`,
			`$X'm' ${evidence}/b.jsonl`,
			`$X\\rm ${evidence}/b.jsonl`,
			`\${X}\${Y}"tee" ${evidence}/b.jsonl`,
			`find ${evidence} -exec wc -l {} \\; -exec env $CMD {} +`,
			`echo 'rm ${evidence}/b.jsonl' | bash /proc/self/root/../dev/stdin`,
			// Brace gaps: a line continuation inside an expansion, a quote inside a double-quoted ${…} (bash and sh).
			`$\\\n{X} ${evidence}/b.jsonl`,
			`"$\\\n{X}" ${evidence}/b.jsonl`,
			`echo "\${U-'"'}"; rm ${evidence}/b.jsonl`,
			`echo "\${U-'}"; rm ${evidence}/b.jsonl; echo "'}"`,
			`echo "\${U-'"'}$(rm ${evidence}/b.jsonl)"`,
			// Round 2 (verify B2): a comment that ends in a backslash still ends its line.
			`true # \\\necho "$(rm ${evidence}/b.jsonl)"`,
			`bash -c 'true # \\\nrm ${evidence}/b.jsonl'`,
		]) {
			assert.equal(bashWritesEvidence(command, dirs), true, command);
		}
		for (const command of [`source ~/.nvm/nvm.sh; cat ${evidence}/b.jsonl`, `echo $X; cat ${evidence}/b.jsonl`, `cat "$F" ${evidence}/b.jsonl`, `cat ${evidence}/b.jsonl | bash scripts/report.sh /dev/stdin`, `echo \`date\`; cat ${evidence}/b.jsonl`, `cat \${X:-a b} ${evidence}/b.jsonl`,
			// A $(…) followed by literal text is a path, not a dynamic name (B3); a script file redirected into a shell (R3-001).
			`$(pwd)/scripts/check.sh ${evidence}/b.jsonl`, `$(git rev-parse --show-toplevel)/scripts/check.sh ${evidence}/b.jsonl`, `cat ${evidence}/b.jsonl | bash -o pipefail scripts/x.sh /dev/stdin`, `sh 0< scripts/x.sh # ${evidence}`,
			// Follow-ups: an expansion before a literal path is a path; shells with option values and a script file; a dynamic argument.
			`\${DIR}/scripts/check.sh ${evidence}/b.jsonl`, `\`pwd\`/scripts/check.sh ${evidence}/b.jsonl`, `$HOME/bin/report ${evidence}/b.jsonl`, `cat \${X}m ${evidence}/b.jsonl`,
			`bash -euo pipefail scripts/x.sh ${evidence}/b.jsonl`, `bash --rcfile r scripts/x.sh ${evidence}/b.jsonl`, `bash - scripts/x.sh ${evidence}/b.jsonl`,
			`cat ${evidence}/b.jsonl | bash -euo pipefail scripts/x.sh`, `cat ${evidence}/b.jsonl | bash --rcfile r scripts/x.sh`, `cat ${evidence}/b.jsonl | bash - scripts/x.sh`,
			`bash scripts/x.sh "$F" ${evidence}/b.jsonl`, `source scripts/env.sh; cat ${evidence}/b.jsonl`, `find ${evidence} -exec env wc -l {} +`,
			// Round 1 (R3-001): a dynamic word after the -exec's ; is find's, not the command's.
			`find ${evidence} -exec wc -l {} \\; -name "$X"`, `find ${evidence} -name "$X" -exec wc -l {} +`, `cat "$X"m ${evidence}/b.jsonl`]) {
			assert.equal(bashWritesEvidence(command, dirs), false, command);
		}
		assert.equal(bashWritesEvidence("$CMD evidence/f.jsonl", dirs, "/h", docs), true, "a relative path from a bg_start cwd");
		assert.equal(bashWritesEvidence("source /dev/stdin <<< 'rm evidence/f.jsonl'", dirs, "/h", docs), true);
	});

	it("spells the blanks $IFS and brace lists make, as bash expands them", () => {
		assert.equal(spellBlanks("rm${IFS}f"), "rm f");
		assert.equal(spellBlanks("rm$IFS/f ${IFS%?}x"), "rm /f  x");
		assert.equal(spellBlanks("$IFSX ${HOME,,} {} {a..c} find . -exec x {} +"), "$IFSX ${HOME,,} {} {a..c} find . -exec x {} +");
		assert.equal(spellBlanks("{rm,f}"), "rm f");
		assert.equal(spellBlanks("a{b,c}d"), "abd acd");
		assert.equal(spellBlanks("{r,x}{m,y}").split(" ").sort().join(" "), "rm ry xm xy");
		assert.deepEqual(new Set(spellBlanks("{cp,x,{f,y}}").split(" ")), new Set(["cp", "x", "f", "y"]));
		assert.equal(spellBlanks("{a{b,c}"), "{ab {ac", "an unbalanced { is text");
		assert.equal(spellBlanks("'{a,b}' x;{c,d}"), "'a b' x;c d", "quotes and operators end a brace word");
		assert.match(spellBlanks("{a,b}".repeat(11)), />/, "past 1024 words: a redirection (fail closed)");
		assert.match(spellBlanks(`${"{".repeat(4000)}${"{a,b}".repeat(9)}`), />/, "past 64 KB of words: a redirection too");
		assert.match(spellBlanks(`${"{a,b}x".repeat(1000)}`), />/, "a brace word past 4096 characters: not read");
	});

	it("lets bash read the evidence", () => {
		for (const command of [`cat ${evidence}/b.jsonl`, `grep fail ${evidence}/b.jsonl | tail -3`, `ls -la ~/.brigadev/repo/evidence`, `jq . ${evidence}/b.jsonl 2>&1`, `tail -n 5 ${evidence}/b.jsonl 2>/dev/null`, `wc -l $HOME/.brigadev/repo/evidence/b.jsonl`, `echo \`cat ${evidence}/b.jsonl\``, `n="$(wc -l < ${evidence}/b.jsonl)"`, `echo "\`ls ~/.brigadev/repo/evidence\`"`, `echo '\`cp x ${evidence}/b.jsonl\`'`, `cat <<'X'\n\`cp x ${evidence}/b.jsonl\`\nX`, `echo "$(echo "$(echo "$(echo "$(cat ${evidence}/b.jsonl)")")")"`,
			`bash -c 'cat ${evidence}/b.jsonl'`, `eval "wc -l ${evidence}/b.jsonl"`, `bash -c 'ls ${evidence}' 2>&1`, `grep -c bash ${evidence}/b.jsonl`, `jq . ${evidence}/b.jsonl | grep sh`, `bash scripts/report.sh ${evidence}/b.jsonl`,
			// A script file with stdin redirected, a shell word that is data, shell options (round 1, R1-003, R1-004).
			`bash scripts/report.sh < ${evidence}/b.jsonl`, `sh < scripts/report.sh # ${evidence}`, `grep -e bash -e "cp x" ${evidence}/b.jsonl`, `bash -o pipefail scripts/x.sh ${evidence}`, nestShells(4, `cat ${evidence}/b.jsonl`),
			// Braces that are not a brace list, a wrapper option value, xargs passing items as arguments (script gaps).
			`jq '{a,b}' ${evidence}/b.jsonl`, `grep -E '{a,b}' ${evidence}/b.jsonl`, `jq '{cp,rm}' ${evidence}/b.jsonl`, `find ${evidence} -name '*.jsonl' -exec wc -l {} +`, `echo {1..3}; cat ${evidence}/b.jsonl`, `echo "\${HOME,,}"; cat ${evidence}/b.jsonl`, `sudo -u root cat ${evidence}/b.jsonl`,
			`ls ${evidence} | xargs -n1 sh -c 'wc -l "$1"' sh`, `ls ${evidence} | xargs wc -l`]) {
			assert.equal(bashWritesEvidence(command, dirs), false, command);
		}
	});

	it("resolves relative paths against the bg_start cwd (docs folder or the evidence folder itself)", () => {
		for (const command of ["echo x >> evidence/f.jsonl", "printf x | tee evidence/f.jsonl", "rm ./evidence/f.jsonl", "echo `rm evidence/f.jsonl`", 'x="$(cp /tmp/f ./evidence/f.jsonl)"', "bash -c 'rm evidence/f.jsonl'", 'eval "rm ./evidence/f.jsonl"', "echo 'rm evidence/f.jsonl' | sh"]) {
			assert.equal(bashWritesEvidence(command, dirs, "/h", docs), true, command);
		}
		const nest = (depth: number, core: string) => Array.from({ length: depth }).reduce<string>((inner) => `echo "$(${inner})"`, core);
		assert.equal(bashWritesEvidence(nest(4, "rm evidence/f.jsonl"), dirs, "/h", docs), true, "four substitutions deep: read");
		assert.equal(bashWritesEvidence(nest(4, "cat evidence/f.jsonl"), dirs, "/h", docs), false, "four deep: a read stays allowed");
		assert.equal(bashWritesEvidence(nest(5, "echo hi"), dirs, "/h", docs), true, "deeper than four: reaches and writes (fail closed), with no evidence word");
		assert.equal(bashWritesEvidence(nest(5, "echo hi"), dirs, "/h"), false, "without a cwd, nothing named: allowed");
		// A brace word too large to read, holding a relative evidence path: reaches and writes (fail closed; round 3, R1-001).
		const hidden = `cp x {evidence,y}${"{,}".repeat(11)}/f.jsonl`;
		assert.equal(bashWritesEvidence(hidden, dirs, "/h", docs), true, hidden);
		assert.equal(bashWritesEvidence(`echo ${"{a,b}".repeat(11)}`, dirs, "/h"), false, "without a cwd, nothing named: allowed");
		assert.equal(bashWritesEvidence("echo x >> f.jsonl", dirs, "/h", evidence), true);
		assert.equal(bashWritesEvidence("echo x >> ../evidence/f.jsonl", dirs, "/h", `${docs}/tasks`), true);
		assert.equal(bashWritesEvidence("cat evidence/f.jsonl", dirs, "/h", docs), false);
		assert.equal(bashWritesEvidence("bash -c 'cat evidence/f.jsonl'", dirs, "/h", docs), false);
		// A heredoc a shell runs is its program; one that is data stays data (round 1, verify B1).
		for (const command of ["bash <<EOF\nrm evidence/f.jsonl\nEOF", "cat <<EOF | sh\nrm evidence/f.jsonl\nEOF", "sh <<'X'\ncp /tmp/f ./evidence/f.jsonl\nX"]) {
			assert.equal(bashWritesEvidence(command, dirs, "/h", docs), true, command);
		}
		assert.equal(bashWritesEvidence("cat <<EOF > out.txt\nsee evidence/f.jsonl\nEOF", dirs, "/h", docs), false);
		// Fail closed (round 2, R1-004): beside a stdin shell, every heredoc body is read, a data one too.
		assert.equal(bashWritesEvidence("cat <<EOF > out.txt\nsee evidence/f.jsonl\nEOF\necho hi | sh", dirs, "/h", docs), true);
		assert.equal(bashWritesEvidence("bash -c 'rm f.jsonl'", dirs, "/h", "/work/project"), false, "a script elsewhere");
		assert.equal(bashWritesEvidence("echo x >> evidence/f.jsonl", dirs, "/h", "/work/project"), false);
		assert.equal(bashWritesEvidence("echo x >> evidence/f.jsonl", dirs, "/h"), false);
	});

	it("ignores writes that do not mention the evidence path", () => {
		for (const command of ["echo x > /tmp/a", "npm test > out.txt", "rm -rf build", `cat ${docs}/tasks/x.md > /tmp/y`]) {
			assert.equal(bashWritesEvidence(command, dirs), false, command);
		}
	});
});

describe("shellCallOf", () => {
	it("knows bash and bg_start, and no other tool", () => {
		assert.deepEqual(shellCallOf("bash", { command: "ls" }), { command: "ls" });
		assert.deepEqual(shellCallOf("bg_start", { command: "npm run dev" }), { command: "npm run dev" });
		assert.deepEqual(shellCallOf("bg_start", { command: "x", cwd: "web", name: "n" }), { command: "x", cwd: "web" });
		for (const tool of ["read", "write", "edit", "bg_status", "bg_kill", "bg_list", "subagent"]) assert.equal(shellCallOf(tool, { command: "ls" }), undefined, tool);
	});

	it("never hands a non-string command to the rules; a blank cwd is no cwd", () => {
		assert.deepEqual(shellCallOf("bg_start", { command: 42, cwd: "  " }), { command: "" });
		assert.deepEqual(shellCallOf("bg_start", undefined), { command: "" });
		assert.deepEqual(shellCallOf("bash", null), { command: "" });
	});

	it("bash never carries a cwd, whatever the input says", () => {
		assert.deepEqual(shellCallOf("bash", { command: "ls", cwd: "/elsewhere" }), { command: "ls" });
	});
});

describe("secure-yolo folders", () => {
	let scratch: string;
	let home: string;
	let agentDir: string;

	before(() => {
		scratch = realpathSync(mkdtempSync(join(tmpdir(), "secure-dirs-")));
		home = join(scratch, "home");
		agentDir = join(home, ".pi", "agent");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(home, "scratch"), { recursive: true });
	});
	after(() => rmSync(scratch, { recursive: true, force: true }));

	const guard = () => ({ home, agentDir });

	it("accepts an absolute folder and returns it canonical", () => {
		assert.deepEqual(checkSecureDir(join(home, "scratch"), guard()), { ok: true, path: join(home, "scratch") });
		assert.deepEqual(checkSecureDir(`${join(home, "scratch")}/`, guard()), { ok: true, path: join(home, "scratch") });
	});

	it("refuses relative paths, the root, the home folder and its ancestors", () => {
		for (const raw of ["", "  ", "relative/dir", "/", home, scratch]) {
			assert.equal(checkSecureDir(raw, guard()).ok, false, raw);
		}
	});

	it("refuses a folder that holds or sits inside the agent settings folder", () => {
		assert.equal(checkSecureDir(join(home, ".pi"), guard()).ok, false);
		assert.equal(checkSecureDir(join(agentDir, "extensions"), guard()).ok, false);
	});

	for (const rel of [".ssh", ".aws", ".docker", ".gnupg", ".kube", join(".config", "gh"), join(".config", "git"), join(".config", "fish"), ".config", join(".aws", "sso")]) {
		it(`refuses ~/${rel}: it is, holds, or sits in a credential or config folder`, () => {
			assert.equal(checkSecureDir(join(home, rel), guard()).ok, false, rel);
		});
	}

	it("refuses a differently-cased credential or agent folder, on every platform, Unicode case folding included (the same fold as isProtectedPath)", () => {
		for (const rel of [".AWS", ".SSH", ".Config", join(".config", "GH"), ".Docker", ".PI", ".ſſh", join(".ſſh", "keys"), ".awſ"]) assert.equal(checkSecureDir(join(home, rel), guard()).ok, false, rel);
		assert.equal(checkSecureDir(home.toUpperCase(), guard()).ok, false);
		assert.equal(checkSecureDir(home.replace(/s/g, "ſ"), guard()).ok, false, "a long-s spelling of the home folder");
		assert.ok(agentDir.includes("s"), "the fixture's agent folder has an s to replace");
		assert.equal(checkSecureDir(agentDir.replace(/s/g, "ſ"), guard()).ok, false, "a long-s spelling of the agent folder");
		assert.equal(checkSecureDir(join(agentDir.toUpperCase(), "x"), guard()).ok, false, "an uppercase spelling of a folder in the agent folder");
		assert.equal(checkSecureDir(join(home, "Scratch"), guard()).ok, true, "a plain folder is still accepted");
		// The sensitive-name patterns see the folder as written: on a case-sensitive disk `.SSH` is not `.ssh` (review R1-002).
		assert.equal(checkSecureDir(join(home, "work", ".SSH"), guard()).ok, process.platform === "linux");
	});

	it("refuses a folder that overlaps the harness docs home or the install root", () => {
		const g = { ...guard(), protectedDirs: [join(home, ".brigadev"), join(scratch, "lib", "brigadev")] };
		for (const raw of [join(home, ".brigadev"), join(home, ".brigadev", "other-repo"), join(scratch, "lib"), join(scratch, "lib", "brigadev", "extensions")]) {
			assert.equal(checkSecureDir(raw, g).ok, false, raw);
		}
		assert.equal(checkSecureDir(join(home, "scratch"), g).ok, true);
	});

	it("drops a system temp root that is the root, the home folder, or holds it", () => {
		assert.deepEqual(trustedTempRoots([join(home, "tmp-ok"), home, scratch, "/"], home), [join(home, "tmp-ok")]);
		assert.ok(tempRoots().every((root) => root === realpathSync(root)));
	});

	it("keeps only valid configured folders, deduplicated", () => {
		const dirs = secureYoloDirs([join(home, "scratch"), `${join(home, "scratch")}/`, "/", 42, "rel", join(home, ".ssh")], guard());
		assert.deepEqual(dirs, [join(home, "scratch")]);
		assert.deepEqual(secureYoloDirs(undefined, guard()), []);
		assert.deepEqual(secureYoloDirs("not-an-array", guard()), []);
	});

	it("names git config and hook files, in any repository, and nothing else", () => {
		for (const path of ["/x/repo/.git/config", "/x/repo/.git/config.worktree", "/x/repo/.git/hooks", "/x/repo/.git/hooks/pre-commit"]) assert.equal(isGitConfigOrHooksPath(path), true, path);
		for (const path of ["/x/repo/.git/HEAD", "/x/repo/docs/config", "/x/repo/.github/hooks/a"]) assert.equal(isGitConfigOrHooksPath(path), false, path);
	});

	it("names protected paths in any mode: agent folder, ~/.pi, install root (unless it is the project), credential and shell files, git config", () => {
		const installRoot = join(scratch, "install");
		const ctx = { home, agentDir, installRoot, projectRoot: join(scratch, "project") };
		for (const path of [join(agentDir, "brigadev.json"), join(home, ".pi", "x"), join(installRoot, "extensions", "guard.ts"), join(home, ".config", "gh", "hosts.yml"), join(home, ".config", "git", "ignore"), join(home, ".config", "fish", "config.fish"), join(home, ".ssh", "id"), join(home, ".gitconfig"), join(home, ".zshrc"), join(scratch, "repo", ".git", "hooks", "pre-commit")]) {
			assert.equal(isProtectedPath(path, ctx), true, path);
		}
		for (const path of [join(home, "scratch", "a.txt"), join(scratch, "plain.txt"), join(scratch, "repo", ".git", "HEAD")]) assert.equal(isProtectedPath(path, ctx), false, path);
		assert.equal(isProtectedPath(join(installRoot, "a.ts"), { ...ctx, projectRoot: installRoot }), false, "the install root is the project");
	});

	it("compares like a case-insensitive disk on every platform: letter case and Unicode case folding (plan-auto-approve verify B1)", () => {
		const installRoot = join(scratch, "install");
		const ctx = { home, agentDir, installRoot, projectRoot: join(scratch, "project") };
		const longS = (path: string) => path.replace(/s/g, "ſ");
		for (const path of [
			join(agentDir.toUpperCase(), "BRIGADEV.JSON"),
			join(home, ".PI", "Agent", "brigadev.json"),
			join(home, ".ZSHRC"),
			join(home, ".SSH", "id"),
			longS(join(home, ".zshrc")),
			longS(join(home, ".ssh", "authorized_keys")),
			longS(join(agentDir, "brigadev.json")),
			join(installRoot.toUpperCase(), "extensions", "guard.ts"),
			join(scratch, "repo", ".GIT", "HOOKS", "pre-commit"),
		]) {
			assert.equal(isProtectedPath(path, ctx), true, path);
		}
		assert.equal(isProtectedPath(join(scratch, "Plain.TXT"), ctx), false);
		assert.equal(isProtectedPath(join(installRoot, "a.ts"), { ...ctx, projectRoot: installRoot.toUpperCase() }), false, "a case variant of the project is still the project");
	});

	describe("/brigadev:yolo-dir", () => {
		const store = () => {
			let settings: BrigadevSettings = {};
			return { read: () => settings, write: (update: BrigadevSettings) => (settings = { ...settings, ...update }), get: () => settings };
		};
		const env = () => ({ ...guard(), tempRoots: [join(scratch, "tmp")] });

		it("adds, lists, and removes folders", () => {
			const s = store();
			assert.match(runYoloDirCommand(`add ${join(home, "scratch")}`, s, env()), /added/);
			assert.deepEqual(s.get().secureYoloDirs, [join(home, "scratch")]);
			assert.match(runYoloDirCommand(`add ${join(home, "scratch")}/`, s, env()), /already/);
			assert.deepEqual(s.get().secureYoloDirs, [join(home, "scratch")]);
			const listed = runYoloDirCommand("list", s, env());
			assert.match(listed, new RegExp(join(scratch, "tmp")));
			assert.match(listed, new RegExp(join(home, "scratch")));
			assert.match(runYoloDirCommand(`remove ${join(home, "scratch")}`, s, env()), /removed/);
			assert.deepEqual(s.get().secureYoloDirs, []);
			assert.match(runYoloDirCommand(`remove ${join(home, "scratch")}`, s, env()), /not a secure-yolo folder/);
		});

		it("refuses an unsafe folder and writes nothing", () => {
			const s = store();
			assert.match(runYoloDirCommand(`add ${home}`, s, env()), /refused/);
			assert.equal(s.get().secureYoloDirs, undefined);
		});

		it("answers usage for anything else", () => {
			assert.match(runYoloDirCommand("frobnicate", store(), env()), /Usage: \/brigadev:yolo-dir/);
		});
	});
});

// extensions/guard.ts loaded for real (Pi's packages stubbed): a `bg_start` call must get the decision `bash` gets.
describe("bg_start is guarded exactly like bash", () => {
	const run = promisify(execFile);
	const saved = { ...process.env };
	// Outside the project and outside the system temp dir (where the parent now writes without asking); never created.
	const OUTSIDE = "/brigadev-test-not-temp";
	let dir: string;
	let repo: string;
	let home: string;
	// Sessions for the commit tests: `clean` and `dirty` are repositories with a nested repository (ignored, with an untested change),
	// a symlink into it, and (dirty only) an untested source change of their own; `outside` is another repository with an untested change.
	let clean: string;
	let dirty: string;
	let outside: string;
	let uninstall: () => void;
	let guard: (pi: any) => void;

	const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	const makeRepo = (path: string, branch: string, file: string) => {
		mkdirSync(path, { recursive: true });
		gitIn(path, "init", "-q", "-b", "main");
		writeFileSync(join(path, file), "1\n");
		gitIn(path, "add", "-A");
		gitIn(path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
		gitIn(path, "checkout", "-qb", branch);
	};
	const makeSession = (path: string) => {
		mkdirSync(join(path, "src"), { recursive: true });
		writeFileSync(join(path, ".gitignore"), "nested/\nlnk\n");
		writeFileSync(join(path, "src", "a.ts"), "1\n");
		makeRepo(path, "feat/x", "src.ts"); // the session's repository is clean
		makeRepo(join(path, "nested"), "feat/n", "n.ts");
		appendFileSync(join(path, "nested", "n.ts"), "2\n"); // untested source change in another repository
		symlinkSync("nested", join(path, "lnk"));
	};

	before(async () => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "brigadev-bg-guard-")));
		repo = join(dir, "repo");
		home = join(dir, "home");
		mkdirSync(join(repo, "sub"), { recursive: true });
		mkdirSync(join(repo, ".ssh"));
		mkdirSync(join(dir, "elsewhere"));
		mkdirSync(join(dir, "other"));
		for (const key of Object.keys(process.env)) if (key.startsWith("BRIGADEV_")) delete process.env[key];
		process.env.BRIGADEV_HOME = home;
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
		git("init", "-q", "-b", "feat/x");
		writeFileSync(join(repo, "src.ts"), "export const a = 1;\n");
		git("add", "-A");
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
		appendFileSync(join(repo, "src.ts"), "export const b = 2;\n"); // a source change with no recorded test: commits are not gated on it
		clean = join(dir, "clean");
		dirty = join(dir, "dirty");
		outside = join(dir, "outrepo");
		makeSession(clean);
		makeSession(dirty);
		appendFileSync(join(dirty, "src", "a.ts"), "2\n");
		makeRepo(outside, "feat/o", "o.ts");
		appendFileSync(join(outside, "o.ts"), "2\n");
		uninstall = installPiStubs();
		guard = (await import("../extensions/guard.ts")).default;
	});

	after(() => {
		uninstall();
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		rmSync(dir, { recursive: true, force: true });
	});

	interface Setup {
		hasUI: boolean;
		/** What the user answers every dialog. */
		answer?: boolean;
		yolo?: boolean;
		/** A stored mode entry, as `/brigadev:mode` once appended it (overrides `yolo`). */
		storedMode?: string;
	}

	async function session(setup: Setup, cwd: string = repo) {
		const handlers: Record<string, Function[]> = {};
		const pi: any = {
			on: (event: string, handler: Function) => (handlers[event] ??= []).push(handler),
			registerCommand: () => {},
			registerShortcut: () => {},
			appendEntry: () => {},
			exec: async (command: string, args: string[], options: { cwd: string }) => {
				try {
					return { stdout: (await run(command, args, { cwd: options.cwd, encoding: "utf8" })).stdout, stderr: "", code: 0 };
				} catch (error: any) {
					return { stdout: String(error.stdout ?? ""), stderr: "", code: typeof error.code === "number" ? error.code : 1 };
				}
			},
		};
		guard(pi);
		const asked: string[] = [];
		const storedMode = setup.storedMode ?? (setup.yolo ? "yolo" : undefined);
		const entries = storedMode ? [{ type: "custom", customType: "brigadev-mode", data: { mode: storedMode } }] : [];
		const ctx: any = { cwd, hasUI: setup.hasUI, sessionManager: { getBranch: () => entries }, ui: { confirm: async (title: string) => (asked.push(title), setup.answer ?? false), notify: () => {}, setStatus: () => {} } };
		for (const handler of handlers.session_start ?? []) await handler({}, ctx);
		let id = 0;
		return {
			asked,
			/** The block reason, or undefined when the call may run. */
			async call(toolName: string, input: Record<string, unknown>): Promise<string | undefined> {
				for (const handler of handlers.tool_call ?? []) {
					const result = await handler({ toolName, toolCallId: String(++id), input }, ctx);
					if (result?.block) return result.reason as string;
				}
				return undefined;
			},
		};
	}

	const outcome = async (toolName: "bash" | "bg_start", input: Record<string, unknown>, setup: Setup, cwd: string = repo) => {
		const s = await session(setup, cwd);
		const reason = await s.call(toolName, input);
		return { reason, asked: s.asked };
	};

	const setups: Array<[string, Setup]> = [
		["no UI", { hasUI: false }],
		["UI, user declines", { hasUI: true, answer: false }],
		["UI, user allows", { hasUI: true, answer: true }],
		["yolo, no UI", { hasUI: false, yolo: true }],
		["yolo, user allows", { hasUI: true, answer: true, yolo: true }],
	];

	// One command per guarded kind; `expect` is what no-UI normal mode does with it (so the comparison below is not vacuous).
	const evidenceLog = () => join(home, "repo", "evidence", "feat-x.jsonl");
	const kinds: Array<[string, () => string, RegExp | undefined]> = [
		["an ordinary command", () => "ls -la", undefined],
		["a hard-deny command", () => "rm -rf ~", /never allowed/],
		["a destructive command", () => "rm -rf build", /User declined/],
		["a delivery command", () => "git push origin feat/x", /User declined/],
		["a dependency command", () => "npm install left-pad", /User declined/],
		["a privileged command", () => "sudo true", /User declined/],
		["a commit (no resolvable default branch, so it asks)", () => "git commit -am change", /User declined: git commit/],
		["a write to the evidence log", () => `echo '{"v":1}' >> ${evidenceLog()}`, /evidence log/],
	];

	for (const [label, command, expected] of kinds) {
		it(`${label}: same decision, same dialogs as bash in every mode`, async () => {
			const text = command();
			for (const [name, setup] of setups) {
				const [viaBash, viaBg] = await Promise.all([outcome("bash", { command: text }, setup), outcome("bg_start", { command: text, name: "x" }, setup)]);
				assert.deepEqual(viaBg, viaBash, `${label} (${name})`);
			}
			const plain = await outcome("bg_start", { command: text }, { hasUI: false });
			if (expected) assert.match(String(plain.reason), expected);
			else assert.equal(plain.reason, undefined);
		});
	}

	it("a hard-deny command is blocked even when the user would say yes", async () => {
		const result = await outcome("bg_start", { command: "rm -rf ~" }, { hasUI: true, answer: true });
		assert.match(String(result.reason), /never allowed/);
		assert.deepEqual(result.asked, []);
	});

	it("asks for a push in both modes and not for ordinary delivery in yolo, as bash does", async () => {
		assert.deepEqual((await outcome("bg_start", { command: "git push" }, { hasUI: true, answer: true })).asked, [PUSH_TITLE]);
		assert.deepEqual((await outcome("bg_start", { command: "git push" }, { hasUI: true, answer: true, yolo: true })).asked, [PUSH_TITLE], "a push always asks");
		assert.deepEqual(await outcome("bg_start", { command: "gh issue create --fill" }, { hasUI: true, answer: true, yolo: true }), { reason: undefined, asked: [] });
		assert.deepEqual((await outcome("bg_start", { command: "rm -rf build" }, { hasUI: true, answer: true, yolo: true })).asked.length, 1, "destructive still asks in yolo");
	});

	it("a stored dsp mode (a removed mode) loads as normal: it still asks", async () => {
		const stored = await outcome("bg_start", { command: "git push" }, { hasUI: true, answer: true, storedMode: "dsp" });
		assert.deepEqual(stored.asked, [PUSH_TITLE]);
		assert.deepEqual((await outcome("bg_start", { command: "npm install left-pad" }, { hasUI: false, storedMode: "dsp" })).reason, "User declined: npm install changes installed dependencies");
	});

	it("a command that reads the evidence log is not blocked", async () => {
		assert.equal((await outcome("bg_start", { command: `tail -f ${evidenceLog()}` }, { hasUI: false })).reason, undefined);
	});

	it("a relative write into the evidence log is blocked like the absolute form when the working directory is the docs folder", async () => {
		const docs = join(home, "repo");
		mkdirSync(join(docs, "evidence"), { recursive: true });
		for (const [command, cwd] of [["echo x >> evidence/feat-x.jsonl", docs], ["printf x | tee ./evidence/feat-x.jsonl", docs], ["echo x >> feat-x.jsonl", join(docs, "evidence")]] as const) {
			const result = await outcome("bg_start", { command, cwd }, { hasUI: false });
			assert.match(String(result.reason), /evidence log/, `${command} in ${cwd}`);
		}
		assert.equal((await outcome("bg_start", { command: "cat evidence/feat-x.jsonl", cwd: docs }, { hasUI: false })).reason, undefined);
	});

	it("a commit from a subdirectory working directory is decided like the same commit through bash", async () => {
		const viaBash = await outcome("bash", { command: "git commit -am change" }, { hasUI: false });
		const viaSub = await outcome("bg_start", { command: "git commit -am change", cwd: "sub" }, { hasUI: false });
		assert.deepEqual(viaSub, viaBash);
	});

	describe("the working directory", () => {
		it("inside the project asks nothing", async () => {
			for (const cwd of ["sub", join(repo, "sub"), ".", "./sub/.."]) {
				assert.deepEqual(await outcome("bg_start", { command: "ls", cwd }, { hasUI: false }), { reason: undefined, asked: [] }, cwd);
			}
		});

		it("outside the project is the write-outside-project rule: declined without a UI", async () => {
			for (const cwd of [join(OUTSIDE, "elsewhere"), `${"../".repeat(40)}brigadev-test-not-temp/elsewhere`, "/"]) {
				const result = await outcome("bg_start", { command: "ls", cwd }, { hasUI: false });
				assert.match(String(result.reason), /User declined write outside the project root/, cwd);
			}
		});

		it("outside the project asks the user, once, and grants that directory only", async () => {
			const s = await session({ hasUI: true, answer: true });
			assert.equal(await s.call("bg_start", { command: "ls", cwd: join(OUTSIDE, "elsewhere") }), undefined);
			assert.deepEqual(s.asked, [OUTSIDE_TITLE]);
			assert.equal(await s.call("bg_start", { command: "ls", cwd: join(OUTSIDE, "elsewhere") }), undefined);
			assert.equal(await s.call("bg_start", { command: "ls", cwd: join(OUTSIDE, "elsewhere", "deeper") }), undefined);
			assert.equal(s.asked.length, 1, "the grant covers that directory and below");
			assert.equal(await s.call("bg_start", { command: "ls", cwd: join(OUTSIDE, "other") }), undefined);
			assert.equal(s.asked.length, 2, "a sibling directory is a new question: the grant was not widened to the parent");
		});

		it("a user who declines blocks the start", async () => {
			const result = await outcome("bg_start", { command: "ls", cwd: join(OUTSIDE, "elsewhere") }, { hasUI: true, answer: false });
			assert.match(String(result.reason), /User declined write outside the project root/);
		});

		it("in the system temp dir starts without asking", async () => {
			assert.deepEqual(await outcome("bg_start", { command: "ls", cwd: join(dir, "elsewhere") }, { hasUI: false }), { reason: undefined, asked: [] });
		});

		it("a sensitive directory asks first, and is declined without a UI", async () => {
			const cwd = join(repo, ".ssh");
			assert.match(String((await outcome("bg_start", { command: "ls", cwd }, { hasUI: false })).reason), /User declined access to sensitive file/);
			const yes = await outcome("bg_start", { command: "ls", cwd }, { hasUI: true, answer: true });
			assert.deepEqual(yes, { reason: undefined, asked: ["brigadev · Needs your permission: work in a folder that may hold secrets"] });
		});

		it("the evidence log folder is never a working directory", async () => {
			const result = await outcome("bg_start", { command: "ls", cwd: join(home, "repo", "evidence") }, { hasUI: true, answer: true });
			assert.match(String(result.reason), /evidence log/);
		});

		it("does not change what bash is asked: the same rules for a file in that directory", async () => {
			const s = await session({ hasUI: true, answer: true });
			assert.equal(await s.call("write", { path: join(OUTSIDE, "elsewhere", "x.txt") }), undefined);
			assert.deepEqual(s.asked, [OUTSIDE_TITLE]);
			assert.equal(await s.call("read", { path: join(repo, ".ssh", "id_rsa") }), undefined);
			assert.deepEqual(s.asked, [OUTSIDE_TITLE, "brigadev · Needs your permission: read a file that may hold secrets"]);
		});
	});

	describe("a commit through the working directory is decided by the repository it runs in", () => {
		const COMMIT = "git commit -am x";
		// A bg_start `cwd` is decided like `cd <cwd> && <command>`: a nested repository (or a symlink into one) is another repository, so the
		// feature-branch waiver does not apply and normal mode asks, while a subdirectory of the session's own repository is not "elsewhere".
		it("normal without a UI: a commit in a nested repository is declined as bash declines `cd nested && git commit`", async () => {
			const [viaBash, viaBg] = await Promise.all([
				outcome("bash", { command: `cd nested && ${COMMIT}` }, { hasUI: false }, clean),
				outcome("bg_start", { command: COMMIT, cwd: "nested" }, { hasUI: false }, clean),
			]);
			assert.match(String(viaBash.reason), /User declined/);
			assert.deepEqual(viaBg, viaBash);
		});

		it("with a UI the user is asked about a bg_start commit elsewhere, as for bash", async () => {
			const [viaBash, viaBg] = await Promise.all([
				outcome("bash", { command: `cd nested && ${COMMIT}` }, { hasUI: true, answer: true }, clean),
				outcome("bg_start", { command: COMMIT, cwd: "nested" }, { hasUI: true, answer: true }, clean),
			]);
			assert.equal(viaBash.asked.length, 1);
			assert.deepEqual(viaBg, viaBash);
		});

		it("an outside repository the user granted as a working directory is still asked about", async () => {
			const viaBg = await outcome("bg_start", { command: COMMIT, cwd: outside }, { hasUI: true, answer: true }, clean);
			assert.ok(viaBg.asked.some((title) => /commit/.test(title)), JSON.stringify(viaBg));
		});

		for (const sub of ["src", ".", "src/"]) {
			it(`bg_start cwd "${sub}" commits like a plain git commit (not "another directory"), with or without untested changes`, async () => {
				for (const cwd of [clean, dirty]) {
					assert.equal((await outcome("bash", { command: COMMIT }, { hasUI: false }, cwd)).reason, undefined);
					assert.equal((await outcome("bg_start", { command: COMMIT, cwd: sub }, { hasUI: false }, cwd)).reason, undefined);
				}
			});
		}

		it("a symlink cwd into a nested repository is decided as `cd lnk && git commit` is", async () => {
			for (const yolo of [false, true]) {
				const [viaBash, viaBg] = await Promise.all([
					outcome("bash", { command: `cd lnk && ${COMMIT}` }, { hasUI: false, yolo }, clean),
					outcome("bg_start", { command: COMMIT, cwd: "lnk" }, { hasUI: false, yolo }, clean),
				]);
				if (!yolo) assert.match(String(viaBash.reason), /User declined/);
				assert.equal(viaBg.reason, viaBash.reason);
			}
		});
	});

	it("the other background tools are not shell commands: the guard leaves them alone", async () => {
		const s = await session({ hasUI: false });
		for (const tool of ["bg_status", "bg_list", "bg_kill"]) assert.equal(await s.call(tool, { id: "bg-1", command: "rm -rf ~" }), undefined, tool);
	});
});
