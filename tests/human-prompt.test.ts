// lib/human-prompt.ts: the guard's permission question and ask_user_choice's choice in Pi's dialogs; the run's abort closes them as no answer.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { askChoice, askPermission, DETAILS_LABEL, type ChoiceAnswer, type PermissionAnswer } from "../lib/human-prompt.ts";

const spec = { title: "brigadev: sensitive file", body: "read .env\n\nAllow?" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A ctx whose confirm dialog stays open until the test settles it; records the options it was given. */
function tuiConfirm() {
	const calls: Array<{ title: string; body: string; signal?: AbortSignal }> = [];
	let settle: (value: boolean) => void = () => {};
	let fail: (error: unknown) => void = () => {};
	const ctx = {
		ui: {
			confirm: (title: string, body: string, opts?: { signal?: AbortSignal }) => {
				calls.push({ title, body, signal: opts?.signal });
				return new Promise<boolean>((resolve, reject) => {
					settle = resolve;
					fail = reject;
				});
			},
		},
	};
	return { ctx, calls, resolve: (value: boolean) => settle(value), reject: (error: unknown) => fail(error) };
}

describe("askPermission", () => {
	const permission = { ...spec, details: "RISK  ● High", sessionLabel: "Yes, and don't ask again this session" };

	it("without details or a third answer it is Pi's confirm", async () => {
		const tui = tuiConfirm();
		const result = askPermission(tui.ctx, spec);
		assert.deepEqual([tui.calls[0].title, tui.calls[0].body], [spec.title, spec.body]);
		tui.resolve(true);
		assert.equal(await result, "yes");
		const no = tuiConfirm();
		const declined = askPermission(no.ctx, spec);
		no.resolve(false);
		assert.equal(await declined, "no");
	});

	it("`show` (the guard's card) replaces the dialogs; its dismissal (null) is a no", async () => {
		const ctx = { ui: { confirm: async () => assert.fail("no confirm") } };
		assert.equal(await askPermission(ctx, permission, undefined, async () => "session"), "session");
		assert.equal(await askPermission(ctx, permission, undefined, async () => null), "no");
	});

	it("an RPC client gets Pi's select with the short text, the third answer, and Show details, which asks again with the details", async () => {
		const rpc = (picks: Array<string | undefined>) => {
			const calls: Array<{ title: string; options: string[]; kind?: string }> = [];
			const ctx = { ui: { confirm: async () => assert.fail("no confirm"), select: async (title: string, options: string[], opts?: { blockedKind?: string }) => (calls.push({ title, options, kind: opts?.blockedKind }), picks.shift()) } };
			return { calls, ctx };
		};
		const short = `${spec.title}\n${spec.body}`;
		const full = `${short}\n\n${permission.details}`;
		const session = rpc([permission.sessionLabel]);
		assert.equal(await askPermission(session.ctx, permission), "session");
		assert.deepEqual(session.calls, [{ title: short, options: ["Yes", permission.sessionLabel, DETAILS_LABEL, "No"], kind: "permission" }]);
		const details = rpc([DETAILS_LABEL, "Yes"]);
		assert.equal(await askPermission(details.ctx, permission), "yes");
		assert.deepEqual(details.calls.map((c) => [c.title, c.options]), [[short, ["Yes", permission.sessionLabel, DETAILS_LABEL, "No"]], [full, ["Yes", permission.sessionLabel, "No"]]]);
		// Without a third answer it is still a select when there are details to show.
		const plain = rpc([DETAILS_LABEL, "No"]);
		assert.equal(await askPermission(plain.ctx, { ...permission, sessionLabel: undefined }), "no");
		assert.deepEqual(plain.calls.map((c) => c.options), [["Yes", DETAILS_LABEL, "No"], ["Yes", "No"]]);
		assert.equal(await askPermission(rpc([undefined]).ctx, permission), "no", "dismissed");
		assert.equal(await askPermission(rpc([DETAILS_LABEL, undefined]).ctx, permission), "no", "dismissed on the details");
		// A client that answers "Show details" where it was not offered gets no second question: it is not a yes.
		const unoffered = rpc([DETAILS_LABEL]);
		assert.equal(await askPermission(unoffered.ctx, { ...permission, details: "" }), "no");
		assert.equal(unoffered.calls.length, 1);
		// No details and no third answer: Pi's confirm.
		assert.equal(await askPermission({ ui: { confirm: async () => true, select: async () => assert.fail("no select") } }, spec), "yes");
	});

	it("an aborted run closes the open dialog and answers no; the dialog's late yes is ignored", async () => {
		const tui = tuiConfirm();
		const run = new AbortController();
		const result = askPermission(tui.ctx, spec, run.signal);
		assert.equal(tui.calls[0].signal?.aborted, false);
		run.abort();
		assert.equal(await result, "no");
		assert.equal(tui.calls[0].signal?.aborted, true, "the dialog got the abort");
		tui.resolve(true);
		await tick();
	});

	it("a run already aborted asks nothing and answers no", async () => {
		const tui = tuiConfirm();
		const run = new AbortController();
		run.abort();
		assert.equal(await askPermission(tui.ctx, spec, run.signal), "no");
		assert.equal(tui.calls.length, 0);
	});

	it("a yes from a dialog that ignored the abort is still a no", async () => {
		const run = new AbortController();
		const ctx = { ui: { confirm: async () => (run.abort(), true) } };
		assert.equal(await askPermission(ctx, spec, run.signal), "no");
	});

	it("an RPC select: an abort after Show details asks nothing more", async () => {
		const run = new AbortController();
		const asked: string[][] = [];
		const aborting = { ui: { confirm: async () => assert.fail("no confirm"), select: async (_t: string, options: string[]) => (asked.push(options), run.abort(), DETAILS_LABEL) } };
		assert.equal(await askPermission(aborting, permission, run.signal), "no");
		assert.equal(asked.length, 1);
	});

	it("a dialog that throws rejects; after an abort its error is ignored", async () => {
		const tui = tuiConfirm();
		const result = askPermission(tui.ctx, spec);
		tui.reject(new Error("boom"));
		await assert.rejects(result, /boom/);
		const aborted = tuiConfirm();
		const run = new AbortController();
		const late = askPermission(aborted.ctx, spec, run.signal);
		run.abort();
		aborted.reject(new Error("aborted"));
		assert.equal(await late, "no");
	});

	it("the card gets a signal that the run's abort aborts", async () => {
		const run = new AbortController();
		let signal: AbortSignal | undefined;
		const result = askPermission({ ui: { confirm: async () => true } }, permission, run.signal, (s) => ((signal = s), new Promise<PermissionAnswer | null>(() => {})));
		assert.equal(signal?.aborted, false);
		run.abort();
		assert.equal(await result, "no");
		assert.equal(signal?.aborted, true);
	});
});

/** A TUI runner that stays open until the test answers; records whether the harness closed it. */
function tuiChoice() {
	let settle: (value: ChoiceAnswer | null) => void = () => {};
	let fail: (error: unknown) => void = () => {};
	const state = { closed: 0, shown: 0 };
	const run = (onClose: (close: () => void) => void) =>
		new Promise<ChoiceAnswer | null>((resolve, reject) => {
			state.shown++;
			settle = resolve;
			fail = reject;
			// A closed component resolves with null, as Pi's `done(null)` does.
			onClose(() => {
				state.closed++;
				resolve(null);
			});
		});
	return { run, state, resolve: (value: ChoiceAnswer | null) => settle(value), reject: (error: unknown) => fail(error) };
}

describe("askChoice", () => {
	it("returns the component's answer, or null when it is dismissed", async () => {
		const tui = tuiChoice();
		const result = askChoice(tui.run);
		tui.resolve({ answer: "Postgres", wasCustom: false });
		assert.deepEqual(await result, { answer: "Postgres", wasCustom: false });
		assert.equal(tui.state.closed, 0);
		const dismissed = tuiChoice();
		const none = askChoice(dismissed.run);
		dismissed.resolve(null);
		assert.equal(await none, null);
	});

	it("an aborted run closes the component and resolves null; a late answer is ignored", async () => {
		const tui = tuiChoice();
		const run = new AbortController();
		const result = askChoice(tui.run, run.signal);
		run.abort();
		assert.equal(await result, null);
		assert.equal(tui.state.closed, 1);
		tui.resolve({ answer: "SQLite", wasCustom: false });
		await tick();
	});

	it("a run already aborted shows nothing", async () => {
		const tui = tuiChoice();
		const run = new AbortController();
		run.abort();
		assert.equal(await askChoice(tui.run, run.signal), null);
		assert.equal(tui.state.shown, 0);
	});

	it("a component that throws rejects", async () => {
		const tui = tuiChoice();
		const result = askChoice(tui.run);
		tui.reject(new Error("render failed"));
		await assert.rejects(result, /render failed/);
	});

	it("a close that throws does not break the abort", async () => {
		const run = new AbortController();
		const result = askChoice((onClose) => {
			onClose(() => {
				throw new Error("cannot close");
			});
			return new Promise<ChoiceAnswer | null>(() => {});
		}, run.signal);
		run.abort();
		assert.equal(await result, null);
	});
});
