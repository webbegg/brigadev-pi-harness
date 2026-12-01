// plan-first S10: the traceability matrix a runner PR body carries: every spec to the tickets that link it (status, commit), the FIX-n linked
// to it, the decisions it names, and its Check; specs without a finished ticket are named.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { traceabilitySection } from "../lib/traceability.ts";

const DOC = [
	"# Feature",
	"Objective: x.",
	"",
	"## Specs",
	"- S1 [D1]: login. Check: `node --test tests/login.test.ts`.",
	"- S2: logout | session. Check: `npm test -- logout`",
	"- S3: audit. Check: the audit log shows it",
	"",
	"## Decisions",
	"- D1: tokens live in the keychain.",
	"",
	"## Tasks",
	"- T1 [S1] acceptance: login tests deps: none done: `! node --test tests/login.test.ts` — done 1a2b3c4 reproduced (x failed as expected); locked 1 file",
	"- T2 [S1,S2] inline: login and logout deps: T1 done: `node --test tests/login.test.ts` — done 5d6e7f8 (y passed)",
	"- T3 [S3] inline: audit deps: none done: `npm test` — dropped not needed",
	"- T4 [all] inline: final suite deps: T2 done: `npm test` — pending",
	"",
	"## Log",
	"- L1 (2026-12-01): start",
	"",
].join("\n");

describe("traceabilitySection (S10)", () => {
	it("one row per spec: its tickets with status and commit, its fixes, its decisions, its check; a spec with no finished ticket is named", () => {
		const lines = traceabilitySection(DOC, [{ id: "FIX-1", specs: ["S1"] }]);
		assert.equal(lines[0], "## Traceability");
		assert.equal(lines[1], "| Spec | Tickets | Decisions | Check |");
		assert.equal(lines[3], "| S1 | T1 done 1a2b3c4 (acceptance), T2 done 5d6e7f8, T4 pending, FIX-1 | D1 | `node --test tests/login.test.ts` |");
		assert.equal(lines[4], "| S2 | T2 done 5d6e7f8, T4 pending | — | `npm test -- logout` |", "a pipe in a spec's text never reaches the table; the check is the spec's");
		assert.equal(lines[5], "| S3 | T3 dropped, T4 pending | — | the audit log shows it |");
		assert.equal(lines[6], "");
		assert.equal(lines[7], "Specs without a finished ticket: S3.");
	});

	it("says so when every spec has a finished ticket, and escapes what could break the table or mention someone", () => {
		const doc = DOC.replace("— dropped not needed", "— done 9a9a9a9 ok").replace("Check: the audit log shows it", "Check: ask @octocat | `x`");
		const lines = traceabilitySection(doc, []);
		assert.equal(lines.at(-1), "Every spec has a finished ticket.");
		assert.ok(lines.includes("| S3 | T3 done 9a9a9a9, T4 pending | — | ask @​octocat \\| `x` |"), lines.join("\n"));
	});

	it("a backslash before a pipe cannot unescape it and split the row (PR 5 R3-002)", () => {
		const lines = traceabilitySection(DOC.replace("Check: the audit log shows it", "Check: a \\\\| b \\| c"), []);
		const row = lines.find((line) => line.startsWith("| S3 "))!;
		assert.equal(row, "| S3 | T3 dropped, T4 pending | — | a \\| b \\| c |");
	});

	it("is empty for a document without specs", () => {
		assert.deepEqual(traceabilitySection("# X\n\n## Tasks\n- T1 [S1] inline: a done: `x` — pending\n", []), []);
	});
});
