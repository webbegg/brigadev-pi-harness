import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { displayPath, localDate } from "../lib/plan-docs.ts";
import { isPlanName } from "../lib/plan-file.ts";

describe("plan names", () => {
	it("are file names in tasks/: no path, no hidden file, .md only", () => {
		for (const ok of ["plan-first-workflow.md", "a.md", "x_1.2.md"]) assert.equal(isPlanName(ok), true, ok);
		for (const bad of ["../x.md", "a/b.md", ".hidden.md", "x.txt", "", "x.md/", "..md", `${"a".repeat(200)}.md`, 3]) assert.equal(isPlanName(bad), false, String(bad));
	});
});

describe("displayPath", () => {
	it("shows the path with the home folder as ~", () => {
		assert.equal(displayPath("/home/u/.brigadev/r/tasks/x.md", "/home/u"), "~/.brigadev/r/tasks/x.md");
		assert.equal(displayPath("/home/user2/x.md", "/home/u"), "/home/user2/x.md");
		assert.equal(displayPath("/tmp/x.md", "/home/u"), "/tmp/x.md");
	});
});

describe("localDate", () => {
	it("is YYYY-MM-DD in local time", () => {
		assert.equal(localDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
	});
});
