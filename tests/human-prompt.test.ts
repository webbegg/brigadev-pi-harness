// lib/human-prompt.ts: a prompt answerable from the TUI or from the bus; the first answer wins, the other side is cancelled.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BUS, createBus, type PromptState } from "../lib/bus.ts";
import { askChoice, askConfirm, askPermission, DETAILS_LABEL, type ChoiceAnswer, type PermissionAnswer } from "../lib/human-prompt.ts";

/** A bus that records every prompt snapshot. */
function setup() {
	const bus = createBus();
	const snapshots: PromptState[] = [];
	bus.on(BUS.prompt, (data) => void snapshots.push(data as PromptState));
	const answer = (id: string, value: unknown) => bus.emit(BUS.action, { action: "answer", id, value });
	return { bus, snapshots, answer };
}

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

const spec = { source: "guard", title: "brigadev: sensitive file", body: "read .env\n\nAllow?" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("askConfirm", () => {
	it("TUI answer wins: published open, then answered by tui; a later web answer is ignored", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		assert.equal(snapshots.length, 1);
		assert.deepEqual({ ...snapshots[0], at: 0, id: "" }, { id: "", kind: "confirm", source: "guard", title: spec.title, body: spec.body, status: "open", at: 0 });
		assert.equal(tui.calls[0].title, spec.title);
		assert.equal(tui.calls[0].body, spec.body);
		assert.equal(tui.calls[0].signal?.aborted, false);

		tui.resolve(true);
		assert.equal(await result, true);
		assert.equal(snapshots.length, 2);
		assert.equal(snapshots[1].id, snapshots[0].id);
		assert.equal(snapshots[1].status, "answered");
		assert.equal(snapshots[1].answer, true);
		assert.equal(snapshots[1].by, "tui");

		answer(snapshots[0].id, false);
		assert.equal(snapshots.length, 2, "the listener is gone once the prompt settled");
	});

	it("Esc (the dialog answers false) is a TUI answer of false", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		tui.resolve(false);
		assert.equal(await result, false);
		assert.deepEqual([snapshots[1].status, snapshots[1].answer, snapshots[1].by], ["answered", false, "tui"]);
	});

	it("a web answer wins: the TUI dialog is aborted, and its late result is ignored", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		answer(snapshots[0].id, true);
		assert.equal(await result, true);
		assert.equal(tui.calls[0].signal?.aborted, true);
		assert.deepEqual([snapshots[1].status, snapshots[1].answer, snapshots[1].by], ["answered", true, "web"]);

		tui.resolve(false);
		await tick();
		assert.equal(snapshots.length, 2, "the aborted dialog's late result publishes nothing");
	});

	it("a TUI dialog that rejects after the abort is ignored", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		answer(snapshots[0].id, false);
		tui.reject(new Error("aborted"));
		assert.equal(await result, false);
		await tick();
		assert.equal(snapshots.length, 2);
	});

	it("a web answer of the wrong type is ignored", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		answer(snapshots[0].id, "yes");
		assert.equal(snapshots.length, 1);
		assert.equal(tui.calls[0].signal?.aborted, false);
		tui.resolve(true);
		assert.equal(await result, true);
		assert.equal(snapshots[1].by, "tui");
	});

	it("an answer for another id is ignored", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		answer("not-this-prompt", true);
		assert.equal(snapshots.length, 1);
		assert.equal(tui.calls[0].signal?.aborted, false);
		tui.resolve(false);
		assert.equal(await result, false);
	});

	it("an answer that arrives while the open snapshot is still being published wins", async () => {
		const { bus, snapshots, answer } = setup();
		bus.on(BUS.prompt, (data) => {
			const prompt = data as PromptState;
			if (prompt.status === "open") answer(prompt.id, true);
		});
		const tui = tuiConfirm();
		assert.equal(await askConfirm(bus, tui.ctx, spec), true);
		assert.equal(snapshots.at(-1)?.by, "web");
		assert.equal(tui.calls[0]?.signal?.aborted ?? true, true);
	});

	it("prompts get distinct ids", async () => {
		const { bus, snapshots } = setup();
		const a = tuiConfirm();
		const b = tuiConfirm();
		const first = askConfirm(bus, a.ctx, spec);
		const second = askConfirm(bus, b.ctx, spec);
		assert.notEqual(snapshots[0].id, snapshots[1].id);
		a.resolve(true);
		b.resolve(true);
		await Promise.all([first, second]);
	});

	it("a dialog that throws leaves no prompt open: the caller sees the error, the snapshot is dismissed", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiConfirm();
		const result = askConfirm(bus, tui.ctx, spec);
		tui.reject(new Error("boom"));
		await assert.rejects(result, /boom/);
		assert.equal(snapshots.length, 2);
		assert.equal(snapshots[1].status, "dismissed");
	});

	it("without a bus it is the plain dialog", async () => {
		const calls: unknown[][] = [];
		const ctx = { ui: { confirm: async (...args: unknown[]) => (calls.push(args), true) } };
		assert.equal(await askConfirm(undefined, ctx, spec), true);
		assert.deepEqual(calls, [[spec.title, spec.body]]);
	});

	it("a listener that throws does not break the prompt", async () => {
		const bus = createBus();
		bus.on(BUS.prompt, () => {
			throw new Error("listener");
		});
		const tui = tuiConfirm();
		const result = askConfirm({ emit: (c, d) => bus.emit(c, d), on: bus.on }, tui.ctx, spec);
		tui.resolve(true);
		assert.equal(await result, true);
	});
});

const choice = { source: "ask", question: "Which database?", options: [{ label: "SQLite", description: "file" }, { label: "Postgres" }], recommended: 1 };

/** A TUI runner that stays open until the test answers; records whether the harness closed it. */
function tuiChoice() {
	let settle: (value: ChoiceAnswer | null) => void = () => {};
	let fail: (error: unknown) => void = () => {};
	const state = { closed: 0 };
	const run = (onClose: (close: () => void) => void) =>
		new Promise<ChoiceAnswer | null>((resolve, reject) => {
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
	it("publishes the options, then the TUI answer", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiChoice();
		const result = askChoice(bus, choice, tui.run);
		assert.equal(snapshots[0].kind, "choice");
		assert.equal(snapshots[0].source, "ask");
		assert.equal(snapshots[0].title, "Which database?");
		assert.deepEqual(snapshots[0].options, choice.options);
		assert.equal(snapshots[0].recommended, 1);
		assert.equal(snapshots[0].status, "open");

		tui.resolve({ answer: "Postgres", wasCustom: false });
		assert.deepEqual(await result, { answer: "Postgres", wasCustom: false });
		assert.deepEqual([snapshots[1].status, snapshots[1].answer, snapshots[1].by], ["answered", "Postgres", "tui"]);
		assert.equal(tui.state.closed, 0);
	});

	it("a web answer by label wins and closes the TUI component", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiChoice();
		const result = askChoice(bus, choice, tui.run);
		answer(snapshots[0].id, "SQLite");
		assert.deepEqual(await result, { answer: "SQLite", wasCustom: false });
		assert.equal(tui.state.closed, 1);
		assert.deepEqual([snapshots[1].status, snapshots[1].answer, snapshots[1].by], ["answered", "SQLite", "web"]);
		await tick();
		assert.equal(snapshots.length, 2, "the closed component's null result publishes nothing");
	});

	it("a web free-text answer is a custom answer", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiChoice();
		const result = askChoice(bus, choice, tui.run);
		answer(snapshots[0].id, "  DuckDB  ");
		assert.deepEqual(await result, { answer: "DuckDB", wasCustom: true });
		assert.equal(snapshots[1].answer, "DuckDB");
		assert.equal(snapshots[1].by, "web");
	});

	it("allowOther: false rejects free text and boolean answers, but still takes a label", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiChoice();
		const result = askChoice(bus, { ...choice, allowOther: false }, tui.run);
		assert.equal(snapshots[0].allowOther, false);
		answer(snapshots[0].id, "DuckDB");
		answer(snapshots[0].id, true);
		assert.equal(snapshots.length, 1);
		assert.equal(tui.state.closed, 0);
		answer(snapshots[0].id, "Postgres");
		assert.deepEqual(await result, { answer: "Postgres", wasCustom: false });
	});

	it("a TUI dismiss (null) publishes dismissed", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiChoice();
		const result = askChoice(bus, choice, tui.run);
		tui.resolve(null);
		assert.equal(await result, null);
		assert.equal(snapshots.length, 2);
		assert.equal(snapshots[1].status, "dismissed");
		assert.equal(snapshots[1].answer, undefined);
	});

	it("a TUI that throws leaves no prompt open", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiChoice();
		const result = askChoice(bus, choice, tui.run);
		tui.reject(new Error("render failed"));
		await assert.rejects(result, /render failed/);
		assert.equal(snapshots.at(-1)?.status, "dismissed");
	});

	it("without a bus it is the TUI alone", async () => {
		assert.deepEqual(await askChoice(undefined, choice, async () => ({ answer: "SQLite", wasCustom: false })), { answer: "SQLite", wasCustom: false });
	});
});

describe("an aborted run closes a pending prompt", () => {
	it("askConfirm: abort closes the TUI dialog, publishes dismissed, answers false, and a late web answer does nothing", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const run = new AbortController();
		const result = askConfirm(bus, tui.ctx, spec, run.signal);
		assert.equal(snapshots[0].status, "open");
		assert.equal(tui.calls[0].signal?.aborted, false);

		run.abort();
		assert.equal(await result, false);
		assert.equal(tui.calls[0].signal?.aborted, true, "the TUI dialog got the abort");
		assert.deepEqual([snapshots.length, snapshots[1].status, snapshots[1].answer], [2, "dismissed", undefined]);

		answer(snapshots[0].id, true);
		assert.equal(snapshots.length, 2, "the listener is gone: a late answer has no effect");
		tui.resolve(true);
		await tick();
		assert.equal(snapshots.length, 2);
	});

	it("askConfirm: a signal that is already aborted asks nothing and answers false", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiConfirm();
		const run = new AbortController();
		run.abort();
		assert.equal(await askConfirm(bus, tui.ctx, spec, run.signal), false);
		assert.equal(tui.calls.length, 0);
		assert.equal(snapshots.length, 0);
	});

	it("askConfirm: a settled prompt stops listening to the signal", async () => {
		const { bus, snapshots } = setup();
		const tui = tuiConfirm();
		const run = new AbortController();
		const result = askConfirm(bus, tui.ctx, spec, run.signal);
		tui.resolve(true);
		assert.equal(await result, true);
		run.abort();
		assert.equal(snapshots.length, 2);
	});

	it("askChoice: abort closes the component, resolves null and publishes dismissed; a late web answer does nothing", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiChoice();
		const run = new AbortController();
		const result = askChoice(bus, choice, tui.run, run.signal);
		run.abort();
		assert.equal(await result, null);
		assert.equal(tui.state.closed, 1);
		assert.equal(snapshots.at(-1)?.status, "dismissed");
		const count = snapshots.length;
		answer(snapshots[0].id, "SQLite");
		assert.equal(snapshots.length, count);
	});

	it("askChoice: a signal that is already aborted shows nothing", async () => {
		const { bus, snapshots } = setup();
		let shown = 0;
		const run = new AbortController();
		run.abort();
		assert.equal(await askChoice(bus, choice, async () => (shown++, null), run.signal), null);
		assert.deepEqual([shown, snapshots.length], [0, 0]);
	});
});

describe("askPermission", () => {
	const permission = { ...spec, details: "RISK  ● High", level: "Medium" as const, sessionLabel: "Yes, and don't ask again this session" };

	it("publishes the details, level, and session label; a web `session` answer is a yes for the session", async () => {
		const { bus, snapshots, answer } = setup();
		let signal: AbortSignal | undefined;
		const result = askPermission(bus, { ui: { confirm: async () => true } }, permission, undefined, (s) => ((signal = s), new Promise<PermissionAnswer | null>(() => {})));
		assert.deepEqual([snapshots[0].details, snapshots[0].level, snapshots[0].sessionLabel], ["RISK  ● High", "Medium", permission.sessionLabel]);
		answer(snapshots[0].id, "session");
		assert.equal(await result, "session");
		assert.equal(signal?.aborted, true, "the card is closed");
		assert.deepEqual([snapshots[1].answer, snapshots[1].forSession, snapshots[1].by], [true, true, "web"]);
	});

	it("without a session label, a web `session` answer is ignored", async () => {
		const { bus, snapshots, answer } = setup();
		const tui = tuiConfirm();
		const result = askPermission(bus, tui.ctx, spec);
		answer(snapshots[0].id, "session");
		assert.equal(snapshots.length, 1);
		tui.resolve(true);
		assert.equal(await result, "yes");
		assert.equal(snapshots[1].forSession, undefined);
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
		assert.equal(await askPermission(undefined, session.ctx, permission), "session");
		assert.deepEqual(session.calls, [{ title: short, options: ["Yes", permission.sessionLabel, DETAILS_LABEL, "No"], kind: "permission" }]);
		const details = rpc([DETAILS_LABEL, "Yes"]);
		assert.equal(await askPermission(undefined, details.ctx, permission), "yes");
		assert.deepEqual(details.calls.map((c) => [c.title, c.options]), [[short, ["Yes", permission.sessionLabel, DETAILS_LABEL, "No"]], [full, ["Yes", permission.sessionLabel, "No"]]]);
		// Without a third answer it is still a select when there are details to show.
		const plain = rpc([DETAILS_LABEL, "No"]);
		assert.equal(await askPermission(undefined, plain.ctx, { ...permission, sessionLabel: undefined }), "no");
		assert.deepEqual(plain.calls.map((c) => c.options), [["Yes", DETAILS_LABEL, "No"], ["Yes", "No"]]);
		assert.equal(await askPermission(undefined, rpc([undefined]).ctx, permission), "no", "dismissed");
		assert.equal(await askPermission(undefined, rpc([DETAILS_LABEL, undefined]).ctx, permission), "no", "dismissed on the details");
		// A client that answers "Show details" where it was not offered gets no second question: it is not a yes.
		const unoffered = rpc([DETAILS_LABEL]);
		assert.equal(await askPermission(undefined, unoffered.ctx, { ...permission, details: "" }), "no");
		assert.equal(unoffered.calls.length, 1);
		// No details and no third answer: Pi's confirm.
		assert.equal(await askPermission(undefined, { ui: { confirm: async () => true, select: async () => assert.fail("no select") } }, spec), "yes");
	});

	it("an RPC select: a web answer while the details are open closes them; an abort after Show details asks nothing more", async () => {
		const { bus, snapshots, answer } = setup();
		const signals: AbortSignal[] = [];
		const ctx = { ui: { confirm: async () => assert.fail("no confirm"), select: (_t: string, _o: string[], opts?: { signal?: AbortSignal }) => (signals.push(opts!.signal!), signals.length === 1 ? Promise.resolve(DETAILS_LABEL) : new Promise<string | undefined>(() => {})) } };
		const result = askPermission(bus, ctx, permission);
		for (let i = 0; i < 20 && signals.length < 2; i++) await new Promise((r) => setImmediate(r));
		assert.equal(signals.length, 2, "the details are open");
		answer(snapshots[0].id, true);
		assert.equal(await result, "yes");
		assert.equal(signals[1].aborted, true, "the details select is closed");

		const run = new AbortController();
		const asked: string[][] = [];
		const aborting = { ui: { confirm: async () => assert.fail("no confirm"), select: async (_t: string, options: string[]) => (asked.push(options), run.abort(), DETAILS_LABEL) } };
		assert.equal(await askPermission(undefined, aborting, permission, run.signal), "no");
		assert.equal(asked.length, 1);
	});

	it("the card's dismissal (null) is a no", async () => {
		const { bus, snapshots } = setup();
		assert.equal(await askPermission(bus, { ui: { confirm: async () => true } }, permission, undefined, async () => null), "no");
		assert.equal(snapshots[1].status, "dismissed");
	});
});
