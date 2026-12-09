// `/brigadev:grill <topic>` (terminal-grill S1): one user message that points the agent at assets/grill.md, and nothing else.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { after, before, describe, it } from "node:test";
import grillExtension from "../extensions/grill.ts";
import { ASSETS_ROOT, PACKAGE_ROOT } from "../lib/runtime.ts";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const GRILL = join(ASSETS_ROOT, "grill.md");

describe("/brigadev:grill (terminal-grill S1)", () => {
	const savedChild = process.env.BRIGADEV_CHILD;
	before(() => delete process.env.BRIGADEV_CHILD);
	after(() => {
		if (savedChild === undefined) delete process.env.BRIGADEV_CHILD;
		else process.env.BRIGADEV_CHILD = savedChild;
	});

	const load = () => {
		const pi = createFakePi();
		grillExtension(pi as never);
		return pi;
	};
	const run = async (args: string, idle: boolean) => {
		const pi = load();
		const ctx = createFakeCtx({ cwd: "/tmp", idle });
		await pi.commands.get("brigadev:grill").handler(args, ctx);
		return { pi, ctx };
	};

	it("registers the command only: no tool, no event hook", () => {
		const pi = load();
		assert.deepEqual([...pi.commands.keys()], ["brigadev:grill"]);
		assert.equal(pi.tools.size, 0);
		assert.equal(pi.handlers.size, 0);
	});

	it("sends one user message naming the absolute path of assets/grill.md, which exists, and the topic verbatim", async () => {
		const topic = 'dark mode for the "settings" page\nand its toggle';
		const { pi, ctx } = await run(`  ${topic}  `, true);
		assert.equal(pi.userMessages.length, 1);
		const text = String(pi.userMessages[0].content);
		assert.ok(isAbsolute(GRILL) && existsSync(GRILL), GRILL);
		assert.ok(text.includes(GRILL), text);
		assert.ok(text.includes(topic), text);
		// The topic is data: it closes the message, after its own label, so nothing the user typed reads as an instruction.
		assert.ok(text.endsWith(`\nTopic:\n${topic}`), text);
		// The topic opens a new feature document as its L1 (the wording may change; these two facts may not).
		assert.match(text, /\bL1\b/);
		assert.match(text, /new feature document/);
		assert.match(text, /resume rule/);
		assert.match(text, /its full grill/, "the command runs the full grill, not Plan first's quick one (plan-auto-approve S5)");
		assert.deepEqual(ctx.notifications, []);
	});

	it("starts a turn when idle and queues a follow-up when the agent is busy", async () => {
		const idle = (await run("x", true)).pi.userMessages[0].options;
		const busy = (await run("x", false)).pi.userMessages[0].options;
		assert.equal(idle?.deliverAs, undefined);
		assert.equal(busy?.deliverAs, "followUp");
		// Both paths reach pi like typed input.
		assert.equal(idle?.expandPromptTemplates, true);
		assert.equal(busy?.expandPromptTemplates, true);
	});

	it("a blank or missing topic shows the usage and sends nothing", async () => {
		for (const args of ["", "   \n "]) {
			const { pi, ctx } = await run(args, true);
			assert.equal(pi.userMessages.length, 0);
			assert.deepEqual(ctx.notifications.map((n) => n.message), ["Usage: /brigadev:grill <topic>"]);
		}
	});

	it("registers nothing in a child session", () => {
		process.env.BRIGADEV_CHILD = "1";
		try {
			const pi = load();
			assert.equal(pi.commands.size, 0);
		} finally {
			delete process.env.BRIGADEV_CHILD;
		}
	});

	it("is listed in the package manifest", () => {
		const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { pi: { extensions: string[] } };
		assert.ok(manifest.pi.extensions.includes("./extensions/grill.ts"));
	});
});
