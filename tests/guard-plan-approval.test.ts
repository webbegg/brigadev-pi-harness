// plan-first-workflow S5: the agent never approves a plan. The guard blocks write/edit calls (parent and child) whose result sets or changes
// a plan's `Approved:` receipt, in any file, and bash writes into the repo docs tasks/ or that carry a receipt; /brigadev:ready
// (deterministic code) is the only writer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { bashWritesPlanApproval, PLAN_APPROVAL_BLOCK, PLAN_DOCS_BASH_BLOCK, writesPlanApproval } from "../lib/guard-rules.ts";
import { installPiStubs } from "./helpers/pi-stubs-loader.ts";
import { selectVia } from "./helpers/rpc-select.ts";

const RECEIPT = "Approved: sha256:0123456789abcdef (2026-11-30)";
const STALE = "Approved: sha256:aaaaaaaaaaaaaaaa (2026-11-29)";
const DOC = (receipt?: string) => ["# F", "Objective: x.", ...(receipt ? [receipt] : []), "", "## Specs", "- S1: a. Check: `t`.", "", "## Log", ""].join("\n");

describe("writesPlanApproval", () => {
	it("write: true when the result sets or changes the header receipt; false when it keeps or drops it", () => {
		assert.equal(writesPlanApproval("write", { content: DOC(RECEIPT) }, undefined), true, "a new file with a receipt");
		assert.equal(writesPlanApproval("write", { content: DOC(RECEIPT) }, DOC()), true);
		assert.equal(writesPlanApproval("write", { content: DOC(RECEIPT) }, DOC(STALE)), true);
		assert.equal(writesPlanApproval("write", { content: `${DOC(STALE)}\nmore` }, DOC(STALE)), false, "keeping the receipt as it is");
		assert.equal(writesPlanApproval("write", { content: DOC() }, DOC(STALE)), false, "removing it only revokes it");
		assert.equal(writesPlanApproval("write", { content: "# F\nObjective: x. Approved by nobody.\n" }, undefined), false);
	});

	it("edit: judged on the file the edits produce, so a partial edit of an existing receipt is caught", () => {
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "Objective: x.", newText: `Objective: x.\n${RECEIPT}` }] }, DOC()), true);
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "aaaaaaaaaaaaaaaa", newText: "0123456789abcdef" }] }, DOC(STALE)), true, "hash only");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "2026-11-29", newText: "2026-11-30" }] }, DOC(STALE)), true, "date only");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "\nB", newText: "\nA" }] }, DOC(STALE.replace("Approved", "Bpproved"))), true, "split into a one-letter edit");
		assert.equal(writesPlanApproval("edit", { oldText: "Objective: x.", newText: `Objective: x.\n${RECEIPT}` }, DOC()), true, "the single-edit form");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "- S1: a.", newText: "- S1: b." }] }, DOC(STALE)), false, "a plan edit");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: `${STALE}\n`, newText: "" }] }, DOC(STALE)), false, "removing a receipt only revokes it");
	});

	it("edit that cannot be replayed: blocked when the file or the new text names a receipt", () => {
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "not there", newText: "x" }] }, DOC(STALE)), true);
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "not there", newText: RECEIPT }] }, DOC()), true);
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "not there", newText: "x" }] }, DOC()), false);
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "x", newText: RECEIPT }] }, undefined), true, "no such file");
	});

	it("a file that exists but could not be read (too large) fails closed for edits", () => {
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "aaaaaaaaaaaaaaaa", newText: "0123456789abcdef" }] }, null), true);
		assert.equal(writesPlanApproval("write", { content: DOC() }, null), false);
		assert.equal(writesPlanApproval("write", { content: DOC(RECEIPT) }, null), true);
	});

	it("replays like pi's edit tool: LF-normalized and fuzzy matches, so a near-receipt cannot be normalized into one", () => {
		const nbsp = RECEIPT.replace("Approved: ", "Approved: ");
		// The fuzzy match succeeds where the exact one fails, and pi writes the normalized file: the NBSP becomes a space.
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "ed: sha256", newText: "ed: sha256" }] }, DOC(nbsp)), true);
		const elsewhere = DOC(nbsp).replace("- S1: a.", "- S1: a b.");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "- S1: a b.", newText: "- S1: a c." }] }, elsewhere), true, "any fuzzy edit normalizes the whole file");
		// A CRLF plan with a receipt: a multi-line edit matches on LF and leaves the receipt alone.
		const crlf = DOC(STALE).replace(/\n/g, "\r\n");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "## Specs\n- S1: a.", newText: "## Specs\n- S1: b." }] }, crlf), false);
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "aaaaaaaaaaaaaaaa (2026-11-29)\n", newText: "0123456789abcdef (2026-11-30)\n" }] }, crlf), true);
	});

	it("the plan review's Reviewed: receipt too (S8): set, counts changed, or fingerprint changed; keeping or dropping it is allowed", () => {
		const REVIEWED = "Reviewed: sha256:0123456789abcdef (2026-11-30) P0 0, P1 0, P2 0, P3 0";
		const BLOCKED = "Reviewed: sha256:0123456789abcdef (2026-11-30) P0 0, P1 0, P2 2, P3 0";
		assert.equal(writesPlanApproval("write", { content: DOC(REVIEWED) }, DOC()), true, "a forged clean review");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "P2 2", newText: "P2 0" }] }, DOC(BLOCKED)), true, "open findings zeroed");
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "- S1: a.", newText: "- S1: b." }] }, DOC(BLOCKED)), false, "a correction elsewhere");
		assert.equal(writesPlanApproval("write", { content: DOC() }, DOC(BLOCKED)), false, "removing it only drops the review");
		assert.equal(bashWritesPlanApproval(`echo '${REVIEWED}' > plan.md`, "/t", "/home/u"), PLAN_APPROVAL_BLOCK);
		assert.match(PLAN_APPROVAL_BLOCK, /Reviewed:/);
	});

	it("an edit that cannot be replayed is blocked when it names a Reviewed: receipt, not for the word alone", () => {
		const missing = { edits: [{ oldText: "NOT THERE", newText: "y" }] };
		assert.equal(writesPlanApproval("edit", { edits: [{ oldText: "NOT THERE", newText: "Reviewed: sha256:0123456789abcdef (2026-11-30) P0 0, P1 0, P2 0, P3 0" }] }, DOC()), true);
		assert.equal(writesPlanApproval("edit", missing, DOC("Reviewed: sha256:0123456789abcdef (2026-11-30) P0 0, P1 0, P2 1, P3 0")), true, "the file has one");
		assert.equal(writesPlanApproval("edit", missing, "notes: a peer reviewed paper\n"), false, "the word alone");
	});

	it("is false for other tools and malformed input", () => {
		assert.equal(writesPlanApproval("read", { content: DOC(RECEIPT) }, undefined), false);
		assert.equal(writesPlanApproval("edit", { edits: "nope" }, DOC()), false);
		assert.equal(writesPlanApproval("write", null, undefined), false);
	});
});

describe("bashWritesPlanApproval", () => {
	const tasks = "/home/u/.brigadev/repo/tasks";
	it("blocks a bash write into the docs tasks/ folder, and any bash write that carries a receipt", () => {
		assert.equal(bashWritesPlanApproval(`sed -i 's/aaaa/bbbb/' ${tasks}/feature.md`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`echo x >> ${tasks}/feature.md`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`printf '${RECEIPT}\\n' > plan.md`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
		// A write that only a substitution runs.
		assert.equal(bashWritesPlanApproval(`echo \`cp x ${tasks}/a.md\``, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`echo "$(rm ${tasks}/a.md)"`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		// A script string a shell or eval runs.
		assert.equal(bashWritesPlanApproval(`bash -c 'cp x ${tasks}/a.md'`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`eval "rm ${tasks}/a.md"`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		// A script with no blank, a stdin shell behind sudo -u, xargs feeding sh -c its script (script gaps).
		assert.equal(bashWritesPlanApproval(`sh -c 'rm\${IFS}${tasks}/a.md'`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`echo 'rm ${tasks}/a.md' | sudo -u root bash`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`echo 'rm ${tasks}/a.md' | xargs sh -c`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		// source of stdin, and a dynamic command name (remaining gaps).
		assert.equal(bashWritesPlanApproval(`source /dev/stdin <<< 'rm ${tasks}/a.md'`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`$CMD ${tasks}/a.md`, tasks, "/home/u"), PLAN_DOCS_BASH_BLOCK);
		assert.equal(bashWritesPlanApproval(`$CMD plan.md ${RECEIPT}`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
		// A receipt spelled with $IFS is a receipt.
		assert.equal(bashWritesPlanApproval(`echo '${RECEIPT.replace(": ", ":${IFS}")}' > plan.md`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
		assert.equal(bashWritesPlanApproval(`sh -c 'cp /tmp/receipt.md plan.md' ${RECEIPT}`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
		// A heredoc a shell runs, by a relative path from a bg_start cwd (round 1, verify B1).
		assert.equal(bashWritesPlanApproval("bash <<EOF\nrm tasks/a.md\nEOF", tasks, "/home/u", "/home/u/.brigadev/repo"), PLAN_DOCS_BASH_BLOCK);
		// A shell reading its program from stdin is not inspected: beside a receipt it counts as a write (fail closed).
		assert.equal(bashWritesPlanApproval(`git commit -m "${RECEIPT}" && echo hi | sh`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
		assert.equal(bashWritesPlanApproval(`echo \`cp /tmp/receipt.md plan.md\` ${RECEIPT}`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
		// Textual, like the unquoted spelling: a write-capable tool (awk, sed, node) counts as a write even when it only reads.
		assert.equal(bashWritesPlanApproval(`grep -c "${RECEIPT} $(shasum plan.md | awk '{print $1}')" plan.md`, tasks, "/home/u"), PLAN_APPROVAL_BLOCK);
	});

	it("lets reads and unrelated writes through", () => {
		assert.equal(bashWritesPlanApproval(`cat ${tasks}/feature.md`, tasks, "/home/u"), undefined);
		assert.equal(bashWritesPlanApproval(`echo \`cat ${tasks}/feature.md\``, tasks, "/home/u"), undefined);
		assert.equal(bashWritesPlanApproval(`bash -c 'cat ${tasks}/feature.md'`, tasks, "/home/u"), undefined);
		assert.equal(bashWritesPlanApproval(`git commit -m "${RECEIPT}" && bash -c 'npm test'`, tasks, "/home/u"), undefined);
		// A receipt beside a substitution that runs no file-changing command.
		assert.equal(bashWritesPlanApproval(`git commit -m "${RECEIPT} $(date)"`, tasks, "/home/u"), undefined);
		assert.equal(bashWritesPlanApproval(`grep -c "${RECEIPT} \`git rev-parse HEAD\`" notes.md`, tasks, "/home/u"), undefined);
		assert.equal(bashWritesPlanApproval("grep -n Approved: notes.md", tasks, "/home/u"), undefined);
		assert.equal(bashWritesPlanApproval("grep Approved: notes.md > out.txt", tasks, "/home/u"), undefined, "names the word, not a receipt");
		assert.equal(bashWritesPlanApproval("echo hi > out.txt", tasks, "/home/u"), undefined);
	});
});

const saved = { ...process.env };
let dir: string, repo: string, home: string;
let uninstall: () => void;
let guard: (pi: any) => void;

before(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "guard-approval-")));
	repo = join(dir, "repo");
	home = join(dir, "home");
	mkdirSync(repo, { recursive: true });
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	for (const k of Object.keys(process.env)) if (k.startsWith("BRIGADEV_")) delete process.env[k];
	process.env.BRIGADEV_HOME = join(home, ".brigadev");
	process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
	uninstall = installPiStubs();
	guard = (await import("../extensions/guard.ts")).default;
});
after(() => {
	uninstall();
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	rmSync(dir, { recursive: true, force: true });
});

async function session(o: { child?: boolean } = {}) {
	const handlers: Record<string, Function[]> = {};
	const pi: any = {
		on: (e: string, h: Function) => (handlers[e] ??= []).push(h),
		registerCommand: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		exec: async () => ({ stdout: "", stderr: "", code: 1 }),
	};
	const prevChild = process.env.BRIGADEV_CHILD;
	if (o.child) process.env.BRIGADEV_CHILD = "1";
	guard(pi);
	if (o.child) prevChild === undefined ? delete process.env.BRIGADEV_CHILD : (process.env.BRIGADEV_CHILD = prevChild);
	const ctx: any = {
		cwd: repo,
		hasUI: true,
		sessionManager: { getBranch: () => [] },
		ui: { confirm: async () => true, notify: () => {}, setStatus: () => {}, select: selectVia(async () => true) },
	};
	for (const h of handlers.session_start ?? []) await h({}, ctx);
	let id = 0;
	return async (toolName: string, input: Record<string, unknown>) => {
		for (const h of handlers.tool_call ?? []) {
			const r = await h({ toolName, toolCallId: String(++id), input }, ctx);
			if (r?.block) return String(r.reason);
		}
		return undefined;
	};
}

describe("guard: plan approval lines (S5)", () => {
	const tasks = () => join(home, ".brigadev", "repo", "tasks");
	const doc = () => join(tasks(), "feature.md");
	beforeEach(() => {
		mkdirSync(tasks(), { recursive: true });
		writeFileSync(doc(), DOC(STALE));
	});

	it("blocks a parent write or edit that sets or changes the receipt, the hash-only edit included", async () => {
		const run = await session();
		assert.equal(await run("write", { path: doc(), content: DOC(RECEIPT) }), PLAN_APPROVAL_BLOCK);
		assert.equal(await run("edit", { path: doc(), edits: [{ oldText: "aaaaaaaaaaaaaaaa", newText: "0123456789abcdef" }] }), PLAN_APPROVAL_BLOCK);
		assert.match(PLAN_APPROVAL_BLOCK, /\/brigadev:ready/);
	});

	it("lets other edits of the feature document through", async () => {
		const run = await session();
		assert.equal(await run("edit", { path: doc(), edits: [{ oldText: "- S1: a.", newText: "- S1: b." }] }), undefined);
		assert.equal(await run("write", { path: join(tasks(), "new.md"), content: DOC() }), undefined);
	});

	it("blocks a subagent too", async () => {
		const run = await session({ child: true });
		assert.equal(await run("edit", { path: doc(), edits: [{ oldText: "aaaaaaaaaaaaaaaa", newText: "0123456789abcdef" }] }), PLAN_APPROVAL_BLOCK);
	});

	it("applies to a plan anywhere: the runner and /brigadev:ready take any path", async () => {
		const run = await session();
		assert.equal(await run("write", { path: join(repo, "plan.md"), content: DOC(RECEIPT) }), PLAN_APPROVAL_BLOCK);
	});

	it("blocks bash writes into tasks/ and bash writes that carry a receipt", async () => {
		const run = await session();
		assert.equal(await run("bash", { command: `sed -i 's/aaaaaaaaaaaaaaaa/0123456789abcdef/' ${doc()}` }), PLAN_DOCS_BASH_BLOCK);
		assert.equal(await run("bash", { command: `echo '${RECEIPT}' > plan.md` }), PLAN_APPROVAL_BLOCK);
	});
});
