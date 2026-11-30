import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { CLOSE_DRAIN_MS, createChildTracker, createProcessSignaller, descendantTargets, failed, installParentExitGuard, KILL_GRACE_MS, listProcessesWithPs, mergeDescendantTargets, output, parseProcessList, runChild, type ChildProcessLike, type ChildRunDeps, type ParentProcessLike, type RunOptions, type RunResult, type SpawnFn } from "../lib/child-run.ts";
import { CHILD_ENV, STRUCTURED_OUTPUT_EXTENSION_PATH } from "../lib/runtime.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Manual timers, so no test waits for real time. */
function fakeTime() {
	let now = 0;
	let nextHandle = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		setTimer: (fn: () => void, ms: number) => {
			const handle = nextHandle++;
			timers.set(handle, { at: now + ms, fn });
			return handle;
		},
		clearTimer: (handle: unknown) => void timers.delete(handle as number),
		advance(ms: number) {
			now += ms;
			for (const [handle, t] of [...timers]) {
				if (t.at <= now) {
					timers.delete(handle);
					t.fn();
				}
			}
		},
		pending: () => timers.size,
	};
}

/** A child in Pi's JSON mode: no stdin (the task is the argv message), JSON lines on stdout. */
class FakeChild extends EventEmitter implements ChildProcessLike {
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	kills: string[] = [];
	/** Set by a test that exercises process-group signalling; a fake without one is signalled through `kill`. */
	pid: number | undefined;
	kill(signal?: NodeJS.Signals) {
		this.kills.push(String(signal));
		return true;
	}
	say(text: string) {
		this.stdout.emit("data", Buffer.from(text));
	}
	line(event: unknown) {
		this.say(`${JSON.stringify(event)}\n`);
	}
	close(code: number | null) {
		this.emit("close", code);
	}
}

const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
	type: "message_end",
	message: { role: "assistant", content: [{ type: "text", text }], provider: "anthropic", model: "claude-x", stopReason: "stop", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } }, ...extra },
});
const settled = (aborted = false) => ({ type: "agent_settled", aborted });
const delta = (text: string) => ({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });

function harness(over: { agent?: Partial<RunOptions["agent"]>; env?: NodeJS.ProcessEnv; signal?: AbortSignal; schema?: RunOptions["schema"]; price?: RunOptions["price"]; onUpdate?: RunOptions["onUpdate"]; deps?: Partial<ChildRunDeps> } = {}) {
	const time = fakeTime();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "brigadev-child-run-"));
	const tmpRoot = path.join(root, "tmp");
	const docs = path.join(root, "docs");
	const cwd = path.join(root, "project");
	for (const dir of [tmpRoot, docs, cwd]) fs.mkdirSync(dir);
	const h = {
		time,
		root,
		tmpRoot,
		docs,
		proc: undefined as FakeChild | undefined,
		spawned: undefined as { command: string; args: string[]; options: Parameters<SpawnFn>[2]; promptFile?: string } | undefined,
		updates: 0,
		/** The result the last update carried (the live snapshot). */
		last: undefined as RunResult | undefined,
		/** Child clock for the partial-update throttle; defaults to a frozen 42. */
		clock: 42,
		start: () => {
			const spawn: SpawnFn = (command, args, options) => {
				const at = args.indexOf("--append-system-prompt");
				h.spawned = { command, args, options, promptFile: at >= 0 ? fs.readFileSync(args[at + 1], "utf8") : undefined };
				h.proc = new FakeChild();
				onSpawn?.();
				return h.proc;
			};
			const options: RunOptions = {
				cwd,
				agent: { name: "scout", description: "d", writer: false, systemPrompt: "You are a scout.", source: "package", filePath: "/a.md", ...over.agent } as RunOptions["agent"],
				request: { agent: "scout", task: "map the code", reason: "Evidence budget" },
				taskText: "## Task\nmap the code",
				route: { model: "anthropic/claude-x", thinking: "low", modelSource: "definition", thinkingSource: "definition" },
				routeLabel: "definition",
				schema: over.schema,
				price: over.price ?? (() => undefined),
				signal: over.signal,
				onUpdate: (r) => {
					h.updates++;
					h.last = r;
					over.onUpdate?.(r);
				},
			};
			const promise = runChild(options, {
				spawn,
				piInvocation: (args) => ({ command: "pi-bin", args: ["--wrapped", ...args] }),
				env: { PATH: "/bin", ...over.env },
				setTimer: time.setTimer,
				clearTimer: time.clearTimer,
				now: () => h.clock,
				tmpRoot,
				docsDir: () => docs,
				// A fake child has a made-up pid: never list or signal real processes unless a test injects its own.
				listProcesses: () => [],
				killPid: () => undefined,
				selfPid: 100,
				...over.deps,
			});
			// Surface a rejection to the test only when it awaits `promise`.
			promise.catch(() => undefined);
			return promise;
		},
		ready: async () => {
			// The run spawns after real async temp-dir I/O, which can take any number of ticks under load: wait for the spawn itself.
			if (!h.proc) {
				await new Promise<void>((resolve) => {
					const ceiling = setTimeout(resolve, 5000);
					onSpawn = () => {
						clearTimeout(ceiling);
						resolve();
					};
				});
			}
			assert.ok(h.proc, "child was spawned");
			return h.proc;
		},
		savedRuns: () => fs.readdirSync(path.join(docs, "runs")),
		saved: (result: RunResult, file: string) => fs.readFileSync(path.join(result.artifactsDir!, file), "utf8"),
	};
	let onSpawn: (() => void) | undefined;
	return h;
}

describe("runChild: spawn and output folding", () => {
	it("spawns Pi in JSON mode with the task as the message, folds JSON lines split across chunks, and saves artifacts", async () => {
		const h = harness({ agent: { writer: true } });
		const promise = h.start();
		const proc = await h.ready();
		assert.equal(h.spawned!.command, "pi-bin");
		assert.deepEqual(h.spawned!.args.slice(0, 4), ["--wrapped", "--mode", "json", "--no-session"]);
		assert.deepEqual(h.spawned!.args.slice(-2), ["--", "## Task\nmap the code"], "the task is the message, after the option terminator");
		assert.equal(h.spawned!.options.shell, false);
		assert.deepEqual(h.spawned!.options.stdio, ["ignore", "pipe", "pipe"], "no stdin: nothing steers or answers a child");
		assert.equal(h.spawned!.options.env[CHILD_ENV.CHILD], "1");
		assert.equal(h.spawned!.options.env.PATH, "/bin");
		assert.equal(h.spawned!.promptFile, "You are a scout.");

		proc.line({ type: "session", version: 3, id: "x", timestamp: "t", cwd: "/p" });
		assert.equal(h.updates, 0, "the session header is a sign of life, not a transcript message");
		const first = JSON.stringify(assistant("hello"));
		proc.say(first.slice(0, 20));
		assert.equal(h.updates, 0, "a partial line is not parsed");
		proc.say(`${first.slice(20)}\n`);
		assert.equal(h.updates, 1);
		proc.say(JSON.stringify(assistant("final answer"))); // no trailing newline: flushed on close
		assert.equal(h.updates, 1);
		proc.close(0);
		const result = await promise;

		assert.equal(h.updates, 2);
		assert.equal(result.exitCode, 0);
		assert.equal(result.messages.length, 2);
		assert.equal(result.model, "anthropic/claude-x");
		assert.equal(result.usage.turns, 2);
		assert.equal(result.usage.input, 20);
		assert.equal(output(result), "final answer");
		assert.ok(!failed(result));

		assert.deepEqual(h.savedRuns(), [result.runId]);
		assert.equal(result.artifactsDir, path.join(h.docs, "runs", result.runId!));
		assert.equal(h.saved(result, "task.md"), "## Task\nmap the code");
		assert.equal(JSON.parse(h.saved(result, "transcript.json")).length, 2);
		const saved = JSON.parse(h.saved(result, "result.json"));
		assert.equal(saved.exitCode, 0);
		assert.equal(saved.output, "final answer");
		assert.equal(saved.endedAt, 42);
		assert.equal(saved.reason, "Evidence budget");
		assert.deepEqual(fs.readdirSync(h.tmpRoot), [], "the temp folder is removed");
		assert.equal(h.time.pending(), 0, "no timer is left armed");
	});

	it("a normal run (settled, then the child exits on its own) is never signalled", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.say(`${JSON.stringify({ type: "agent_start" })}\n${JSON.stringify(assistant("tail"))}\n${JSON.stringify(settled())}\n`);
		proc.emit("exit", 0, null);
		proc.close(0);
		const result = await promise;
		assert.equal(output(result), "tail");
		assert.equal(result.exitCode, 0);
		assert.deepEqual(proc.kills, []);
		assert.equal(h.time.pending(), 0);
	});

	it("prices zero-cost bridge turns through the injected calculator", async () => {
		const h = harness({ price: (_provider, _model, usage) => ({ ...usage.cost, total: 0.5 }) });
		const promise = h.start();
		const proc = await h.ready();
		proc.line(assistant("ok", { provider: "claude-bridge", model: "claude-x", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }));
		proc.close(0);
		assert.equal((await promise).usage.cost, 0.5);
	});
});

describe("runChild: multi-byte UTF-8 split across stdout/stderr chunks stays intact", () => {
	const TEXT = "é 日本 😀 end";

	it("a streamed delta and a final message fold intact when every byte arrives in its own chunk", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		const feed = (text: string) => {
			for (const byte of Buffer.from(text)) proc.stdout.emit("data", Buffer.from([byte]));
		};
		feed(`${JSON.stringify(delta(TEXT))}\n`);
		assert.equal(h.last!.partial, TEXT);
		feed(`${JSON.stringify(assistant(TEXT))}\n`);
		proc.close(0);
		const result = await promise;
		assert.equal(output(result), TEXT);
		assert.ok(!output(result).includes("�"));
	});

	it("stderr decodes the same way, and a character cut off by the end of the stream is flushed on close", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		const bytes = Buffer.from("日本 oops");
		proc.stderr.emit("data", bytes.subarray(0, 1));
		proc.stderr.emit("data", bytes.subarray(1));
		proc.stderr.emit("data", Buffer.from([0xe6, 0x97])); // a 3-byte character that never completes
		proc.close(1);
		const result = await promise;
		assert.equal(result.stderr, "日本 oops�");
	});

	it("a final line without a newline is flushed through the decoder on close", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		const bytes = Buffer.from(JSON.stringify(assistant(TEXT)));
		const at = bytes.indexOf(Buffer.from("日")) + 1;
		proc.stdout.emit("data", bytes.subarray(0, at));
		proc.stdout.emit("data", bytes.subarray(at));
		proc.close(0);
		assert.equal(output(await promise), TEXT);
	});
});

describe("runChild: live partial text", () => {
	it("folds streaming deltas into result.partial, updates at most every 100 ms, and clears it on the matching message_end", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.line({ type: "message_start", message: { role: "assistant", content: [] } });
		assert.equal(h.updates, 0, "nothing was buffered, so nothing changed");
		h.clock = 1000;
		proc.line(delta("Hel"));
		assert.equal(h.updates, 1);
		assert.equal(h.last!.partial, "Hel");
		h.clock = 1050;
		proc.line(delta("lo"));
		assert.equal(h.updates, 1, "throttled");
		assert.equal(h.last!.partial, "Hello", "the snapshot is current even when no update was sent");
		h.clock = 1100;
		proc.line(delta(" world"));
		assert.equal(h.updates, 2);
		proc.line(assistant("Hello world"));
		assert.equal(h.updates, 3, "a finished message is never throttled");
		assert.equal(h.last!.partial, undefined);
		proc.close(0);
		const result = await promise;
		assert.equal(result.partial, undefined);
		assert.equal(JSON.parse(h.saved(result, "result.json")).output, "Hello world");
	});

	it("a child killed mid-message does not keep the partial text in its result", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.line(delta("half a sent"));
		assert.equal(h.last!.partial, "half a sent");
		proc.close(1);
		assert.equal((await promise).partial, undefined);
	});

	it("streaming deltas are signs of life for the stall watchdog", async () => {
		const h = harness({ env: { BRIGADEV_STALL_TIMEOUT_MS: "60000" } });
		const promise = h.start();
		const proc = await h.ready();
		h.time.advance(59_000);
		proc.line(delta("still thinking"));
		h.time.advance(59_000);
		assert.deepEqual(proc.kills, []);
		proc.close(0);
		await promise;
	});
});

describe("runChild: failures", () => {
	it("captures stderr and reports a non-zero exit as failed, with the error in the saved result", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.stderr.emit("data", Buffer.from("boom: bad flag\n"));
		proc.close(2);
		const result = await promise;
		assert.equal(result.exitCode, 2);
		assert.equal(result.stderr, "boom: bad flag\n");
		assert.ok(failed(result));
		assert.equal(output(result), "boom: bad flag");
		const saved = JSON.parse(h.saved(result, "result.json"));
		assert.equal(saved.exitCode, 2);
		assert.equal(saved.output, "boom: bad flag");
	});

	it("a spawn error settles as exit 1 with the error on stderr", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.emit("error", new Error("ENOENT pi"));
		const result = await promise;
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /ENOENT pi/);
	});

	it("keeps the child's own error message and stop reason", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.line(assistant("", { stopReason: "error", errorMessage: "429 rate limit" }));
		proc.close(0);
		const result = await promise;
		assert.ok(failed(result));
		assert.equal(result.stopReason, "error");
		assert.equal(output(result), "429 rate limit");
	});
});

describe("runChild: abort", () => {
	it("SIGTERM at once, SIGKILL after 5 s if the child is still there, then rejects and still saves the folder", async () => {
		const abort = new AbortController();
		const h = harness({ signal: abort.signal });
		const promise = h.start();
		const proc = await h.ready();
		abort.abort();
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		h.time.advance(4999);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		h.time.advance(1);
		assert.deepEqual(proc.kills, ["SIGTERM", "SIGKILL"]);
		proc.close(null);
		await assert.rejects(promise, /Subagent was aborted/);
		assert.equal(h.savedRuns().length, 1);
		assert.deepEqual(fs.readdirSync(h.tmpRoot), []);
		assert.equal(h.time.pending(), 0);
	});

	it("no SIGKILL when the child exits within the grace period", async () => {
		const abort = new AbortController();
		const h = harness({ signal: abort.signal });
		const promise = h.start();
		const proc = await h.ready();
		abort.abort();
		proc.close(null);
		await assert.rejects(promise, /Subagent was aborted/);
		h.time.advance(10_000);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
	});

	it("an already-aborted signal terminates the child as soon as it is spawned", async () => {
		const abort = new AbortController();
		abort.abort();
		const h = harness({ signal: abort.signal });
		const promise = h.start();
		const proc = await h.ready();
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		proc.close(null);
		await assert.rejects(promise, /Subagent was aborted/);
	});
});

describe("runChild: stall watchdog", () => {
	it("terminates a silent child, and the stall wins over the child's own aborted report", async () => {
		const h = harness({ env: { BRIGADEV_STALL_TIMEOUT_MS: "60000" } });
		const promise = h.start();
		const proc = await h.ready();
		h.time.advance(59_000);
		assert.deepEqual(proc.kills, []);
		proc.line({ type: "turn_start" }); // a sign of life restarts the budget
		h.time.advance(59_000);
		assert.deepEqual(proc.kills, []);
		h.time.advance(1_000);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		proc.line(assistant("", { stopReason: "aborted" }));
		proc.close(143);
		const result = await promise;
		assert.equal(result.exitCode, 1);
		assert.equal(result.stopReason, "error");
		assert.equal(result.errorMessage, "stalled for 1 min after: turn_start");
		assert.ok(failed(result));
		assert.equal(JSON.parse(h.saved(result, "result.json")).errorMessage, "stalled for 1 min after: turn_start");
	});

	it("allows the longer tool budget while a tool call is in flight", async () => {
		const h = harness({ env: { BRIGADEV_STALL_TIMEOUT_MS: "1000", BRIGADEV_TOOL_STALL_TIMEOUT_MS: "5000" } });
		const promise = h.start();
		const proc = await h.ready();
		proc.line({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }], stopReason: "toolUse" } });
		h.time.advance(4_999);
		assert.deepEqual(proc.kills, []);
		h.time.advance(1);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		proc.close(null);
		assert.match((await promise).errorMessage ?? "", /^stalled for 0\.1 min after: tool bash$/);
	});

	it("a child that settled but never exits is terminated at the stall budget and keeps its finished result", async () => {
		const h = harness({ env: { BRIGADEV_STALL_TIMEOUT_MS: "60000" } });
		const promise = h.start();
		const proc = await h.ready();
		proc.line(assistant("the answer"));
		proc.line(settled());
		h.time.advance(60_000);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		proc.close(143);
		const result = await promise;
		assert.equal(result.exitCode, 0, "our own stop of a finished child is not its outcome");
		assert.equal(result.errorMessage, undefined);
		assert.ok(!failed(result));
		assert.equal(output(result), "the answer");
	});
});

describe("runChild: structured output", () => {
	const schema = { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } };
	const call = { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "structured_output", arguments: { verdict: "ok" } }], stopReason: "toolUse" } };
	const accepted = { type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "structured_output", isError: false, content: [] } };

	it("keeps the validated payload", async () => {
		const h = harness({ agent: { outputSchema: "/x/schema.json" }, schema });
		const promise = h.start();
		const proc = await h.ready();
		assert.ok(h.spawned!.args.includes(STRUCTURED_OUTPUT_EXTENSION_PATH));
		proc.line(call);
		proc.line(accepted);
		proc.close(0);
		const result = await promise;
		assert.deepEqual(result.structured, { verdict: "ok" });
		assert.ok(!failed(result));
	});

	it("fails a run that finished without calling structured_output", async () => {
		const h = harness({ agent: { outputSchema: "/x/schema.json" }, schema });
		const promise = h.start();
		const proc = await h.ready();
		proc.line(assistant("done, no payload"));
		proc.close(0);
		const result = await promise;
		assert.equal(result.stopReason, "error");
		assert.equal(result.errorMessage, "Subagent finished without calling structured_output.");
		assert.ok(failed(result));
		assert.equal(JSON.parse(h.saved(result, "result.json")).stopReason, "error");
	});
});

describe("runChild: abort names the saved folder (LOOP R3-003)", () => {
	it("the abort error carries the run's folder path", async () => {
		const abort = new AbortController();
		const h = harness({ signal: abort.signal });
		const promise = h.start();
		const proc = await h.ready();
		abort.abort();
		proc.close(null);
		await assert.rejects(promise, (error: Error) => /^Subagent was aborted/.test(error.message) && error.message.includes(path.join(h.docs, "runs", h.savedRuns()[0])));
		assert.equal(h.savedRuns().length, 1, "saved once");
	});

	it("the abort error stays plain when the folder could not be written", async () => {
		const abort = new AbortController();
		const h = harness({ signal: abort.signal });
		fs.writeFileSync(path.join(h.docs, "runs"), "not a folder");
		const promise = h.start();
		const proc = await h.ready();
		abort.abort();
		proc.close(null);
		await assert.rejects(promise, (error: Error) => error.message === "Subagent was aborted");
	});
});

describe("runChild: artifacts", () => {
	it("a failed artifact write never fails the run", async () => {
		const h = harness();
		fs.writeFileSync(path.join(h.docs, "runs"), "not a folder"); // mkdir <docs>/runs/<id> now fails
		const promise = h.start();
		const proc = await h.ready();
		proc.line(assistant("fine"));
		proc.close(0);
		const result = await promise;
		assert.equal(result.exitCode, 0);
		assert.equal(result.artifactsDir, undefined);
	});
});

/** Resolves true when the promise settled within a real 300 ms, false when it is still pending (a hang). */
const settlesSoon = (promise: Promise<unknown>) =>
	Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300).unref())]);

describe("runChild: a throwing caller hook never stops the run from settling", () => {
	it("onUpdate throwing in a data chunk does not escape the stream handler; the run still settles with its output", async () => {
		const h = harness({
			onUpdate: () => {
				throw new Error("ui hook bug");
			},
		});
		const promise = h.start();
		const proc = await h.ready();
		assert.doesNotThrow(() => proc.line(assistant("first")));
		assert.doesNotThrow(() => proc.line(assistant("second")), "every line is folded even though the hook threw on the one before");
		assert.doesNotThrow(() => proc.line(settled()));
		assert.doesNotThrow(() => proc.close(0));
		assert.equal(await settlesSoon(promise), true, "settled");
		const result = await promise;
		assert.equal(result.exitCode, 0);
		assert.equal(result.messages.length, 2);
		assert.equal(output(result), "second");
		assert.equal(h.time.pending(), 0, "no timer is left armed");
	});

	it("onUpdate throwing on the last line (flushed by close) still reaches settlement", async () => {
		const h = harness({
			onUpdate: () => {
				throw new Error("ui hook bug");
			},
		});
		const promise = h.start();
		const proc = await h.ready();
		proc.say(JSON.stringify(assistant("tail without newline")));
		assert.doesNotThrow(() => proc.close(0));
		assert.equal(await settlesSoon(promise), true, "the close handler reached settlement");
		const result = await promise;
		assert.equal(output(result), "tail without newline");
		assert.equal(h.time.pending(), 0);
		assert.deepEqual(fs.readdirSync(h.tmpRoot), [], "the temp folder is removed");
	});

	it("a hook that throws on every call cannot stop a stall from settling the run", async () => {
		const h = harness({
			env: { BRIGADEV_STALL_TIMEOUT_MS: "1000" },
			onUpdate: () => {
				throw new Error("ui hook bug");
			},
		});
		const promise = h.start();
		const proc = await h.ready();
		proc.line(delta("working"));
		assert.doesNotThrow(() => h.time.advance(5000), "the watchdog's termination is not blocked by the hook");
		assert.ok(proc.kills.includes("SIGTERM"));
		proc.close(null);
		assert.equal(await settlesSoon(promise), true);
		assert.equal((await promise).stopReason, "error");
	});
});

describe("runChild: the run settles when the child exits even if `close` never comes", () => {
	it("settles CLOSE_DRAIN_MS after `exit` without `close`, keeping the output it already read", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		let done = false;
		void promise.then(() => (done = true));
		proc.line(assistant("answer"));
		proc.say(JSON.stringify(assistant("last line, no newline")));
		proc.emit("exit", 0, null); // a grandchild holds the pipes: `close` never follows
		h.time.advance(CLOSE_DRAIN_MS - 1);
		await tick();
		assert.equal(done, false, "still draining output");
		h.time.advance(1);
		assert.equal(await settlesSoon(promise), true);
		const result = await promise;
		assert.equal(result.exitCode, 0);
		assert.equal(output(result), "last line, no newline");
		assert.equal(h.time.pending(), 0);
		assert.deepEqual(fs.readdirSync(h.tmpRoot), []);
	});

	it("a `close` that follows `exit` in time settles at once with the output that arrived in between", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.emit("exit", 3, null);
		proc.line(assistant("flushed after exit"));
		proc.close(3);
		const result = await promise;
		assert.equal(result.exitCode, 3);
		assert.equal(output(result), "flushed after exit");
		assert.equal(h.time.pending(), 0, "the drain timer was cleared by close");
	});

	it("output arriving after the run settled does not change its result", async () => {
		const h = harness();
		const promise = h.start();
		const proc = await h.ready();
		proc.line(assistant("before"));
		proc.emit("exit", 0, null);
		h.time.advance(CLOSE_DRAIN_MS);
		const result = await promise;
		assert.doesNotThrow(() => proc.line(assistant("too late")));
		proc.stderr.emit("data", Buffer.from("too late"));
		proc.close(0);
		assert.equal(output(result), "before");
		assert.equal(result.stderr, "");
	});

	it("an abort whose child exits but never closes still settles", async () => {
		const controller = new AbortController();
		const h = harness({ signal: controller.signal });
		const promise = h.start();
		const proc = await h.ready();
		controller.abort();
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		proc.emit("exit", null, "SIGTERM");
		h.time.advance(CLOSE_DRAIN_MS);
		assert.equal(await settlesSoon(promise), true);
		await assert.rejects(promise, /aborted/);
		assert.equal(h.time.pending(), 0, "the SIGKILL timer is gone");
	});
});

describe("runChild: the child runs in its own process group and signals reach the group", () => {
	const groupHarness = (over: Parameters<typeof harness>[0] = {}) => {
		const groupKills: Array<[number, string]> = [];
		const h = harness({
			...over,
			deps: {
				platform: "linux",
				killGroup: (pid, signal) => void groupKills.push([pid, signal]),
				...over.deps,
			},
		});
		return { h, groupKills };
	};

	it("spawns detached (a new group) off Windows, and not on win32", async () => {
		const linux = groupHarness();
		const p1 = linux.h.start();
		const c1 = await linux.h.ready();
		assert.equal(linux.h.spawned!.options.detached, true);
		c1.close(0);
		await p1;
		const win = groupHarness({ deps: { platform: "win32" } });
		const p2 = win.h.start();
		const c2 = await win.h.ready();
		assert.equal(win.h.spawned!.options.detached, false);
		c2.close(0);
		await p2;
	});

	it("abort signals the group with SIGTERM, then SIGKILL after the grace, instead of the lone child", async () => {
		const controller = new AbortController();
		const { h, groupKills } = groupHarness({ signal: controller.signal });
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		controller.abort();
		assert.deepEqual(groupKills, [[4242, "SIGTERM"]]);
		h.time.advance(KILL_GRACE_MS);
		assert.deepEqual(groupKills, [[4242, "SIGTERM"], [4242, "SIGKILL"]]);
		assert.deepEqual(proc.kills, [], "the group signal covers the child");
		proc.close(null);
		await assert.rejects(promise, /aborted/);
	});

	it("falls back to the child itself when signalling the group throws", async () => {
		const controller = new AbortController();
		const attempts: string[] = [];
		const { h } = groupHarness({
			signal: controller.signal,
			deps: {
				killGroup: (pid, signal) => {
					attempts.push(`${pid}:${signal}`);
					throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
				},
			},
		});
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 77;
		controller.abort();
		assert.deepEqual(attempts, ["77:SIGTERM"]);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		h.time.advance(KILL_GRACE_MS);
		assert.deepEqual(proc.kills, ["SIGTERM", "SIGKILL"]);
		proc.close(null);
		await assert.rejects(promise, /aborted/);
	});

	it("signals the child alone when it has no pid, and on win32 even with one", async () => {
		for (const [platform, pid] of [["linux", undefined], ["win32", 99]] as const) {
			const controller = new AbortController();
			const { h, groupKills } = groupHarness({ signal: controller.signal, deps: { platform } });
			const promise = h.start();
			const proc = await h.ready();
			proc.pid = pid;
			controller.abort();
			assert.deepEqual(groupKills, [], platform);
			assert.deepEqual(proc.kills, ["SIGTERM"], platform);
			proc.close(null);
			await assert.rejects(promise, /aborted/);
		}
	});

	it("a child that exited but left the pipes held is cleaned up: the group gets SIGKILL when the drain gives up", async () => {
		const { h, groupKills } = groupHarness();
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 555;
		proc.emit("exit", 0, null);
		assert.deepEqual(groupKills, [], "nothing is killed while output may still drain");
		h.time.advance(CLOSE_DRAIN_MS);
		await promise;
		assert.deepEqual(groupKills, [[555, "SIGKILL"]]);
	});

	it("a normal exit and close never signal anything", async () => {
		const { h, groupKills } = groupHarness();
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 556;
		proc.emit("exit", 0, null);
		proc.close(0);
		await promise;
		assert.deepEqual(groupKills, []);
		assert.deepEqual(proc.kills, []);
	});
});

describe("createChildTracker: every live child in one place, with a bounded forced shutdown", () => {
	it("tracks a running child from spawn until the run settles", async () => {
		const tracker = createChildTracker();
		const h = harness({ deps: { tracker } });
		const promise = h.start();
		const proc = await h.ready();
		assert.equal(tracker.size(), 1);
		proc.close(0);
		await promise;
		assert.equal(tracker.size(), 0);
	});

	it("a spawn error releases the child too", async () => {
		const tracker = createChildTracker();
		const h = harness({ deps: { tracker } });
		const promise = h.start();
		const proc = await h.ready();
		proc.emit("error", new Error("ENOENT"));
		await promise;
		assert.equal(tracker.size(), 0);
	});

	it("killAll signals every tracked child's group now", async () => {
		const tracker = createChildTracker({ listProcesses: () => [] });
		const groupKills: Array<[number, string]> = [];
		const deps: Partial<ChildRunDeps> = { tracker, platform: "linux", killGroup: (pid, signal) => void groupKills.push([pid, signal]) };
		const a = harness({ deps });
		const b = harness({ deps });
		const pa = a.start();
		const pb = b.start();
		(await a.ready()).pid = 11;
		(await b.ready()).pid = 12;
		tracker.killAll("SIGKILL");
		// Each run spawns after its own async temp-dir setup, so the two register in either order.
		assert.deepEqual(groupKills.sort(([x], [y]) => x - y), [[11, "SIGKILL"], [12, "SIGKILL"]]);
		a.proc!.close(null);
		b.proc!.close(null);
		await Promise.all([pa, pb]);
	});

	it("shutdown: SIGTERM, resolves as soon as every child settled, no SIGKILL", async () => {
		const tracker = createChildTracker();
		const time = fakeTime();
		const h = harness({ deps: { tracker } });
		const promise = h.start();
		const proc = await h.ready();
		let shut = false;
		const shutdown = tracker.shutdown({ graceMs: 6000, setTimer: time.setTimer, clearTimer: time.clearTimer }).then(() => (shut = true));
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		await tick();
		assert.equal(shut, false);
		proc.close(null);
		await promise.catch(() => undefined);
		await shutdown;
		assert.deepEqual(proc.kills, ["SIGTERM"], "no SIGKILL for a child that stopped");
		assert.equal(time.pending(), 0, "the grace timer is cleared");
	});

	it("shutdown: a child that ignores SIGTERM is SIGKILLed after the grace and shutdown still returns", async () => {
		const tracker = createChildTracker();
		const time = fakeTime();
		const h = harness({ deps: { tracker } });
		const promise = h.start();
		const proc = await h.ready();
		let shut = false;
		const shutdown = tracker.shutdown({ graceMs: 6000, setTimer: time.setTimer, clearTimer: time.clearTimer }).then(() => (shut = true));
		time.advance(5999);
		await tick();
		assert.equal(shut, false);
		assert.deepEqual(proc.kills, ["SIGTERM"]);
		time.advance(1);
		await shutdown;
		assert.deepEqual(proc.kills, ["SIGTERM", "SIGKILL"], "survivors are killed before shutdown returns");
		proc.close(null);
		await promise.catch(() => undefined);
	});

	it("shutdown with no live child resolves at once and arms nothing", async () => {
		const time = fakeTime();
		await createChildTracker().shutdown({ graceMs: 6000, setTimer: time.setTimer, clearTimer: time.clearTimer });
		assert.equal(time.pending(), 0);
	});

	it("a kill function that throws does not stop the others or the shutdown", async () => {
		const tracker = createChildTracker();
		const seen: string[] = [];
		tracker.add(() => {
			throw new Error("gone");
		});
		tracker.add((signal) => void seen.push(signal));
		const time = fakeTime();
		const shutdown = tracker.shutdown({ graceMs: 10, setTimer: time.setTimer, clearTimer: time.clearTimer });
		time.advance(10);
		await shutdown;
		assert.deepEqual(seen, ["SIGTERM", "SIGKILL"]);
	});

	it("killAllNow SIGKILLs every tracked child group synchronously and never throws", async () => {
		const tracker = createChildTracker({ listProcesses: () => [] });
		tracker.killAllNow(); // nothing tracked
		const groupKills: Array<[number, string]> = [];
		const deps: Partial<ChildRunDeps> = { tracker, platform: "linux", killGroup: (pid, signal) => void groupKills.push([pid, signal]) };
		const a = harness({ deps });
		const b = harness({ deps });
		const pa = a.start();
		const pb = b.start();
		(await a.ready()).pid = 21;
		(await b.ready()).pid = 22;
		tracker.killAllNow();
		assert.deepEqual(groupKills.sort(([x], [y]) => x - y), [[21, "SIGKILL"], [22, "SIGKILL"]]);
		a.proc!.close(null);
		b.proc!.close(null);
		await Promise.all([pa, pb]);
	});

	it("killAllNow with a throwing kill function does not throw and still reaches the others", () => {
		const tracker = createChildTracker();
		const seen: string[] = [];
		tracker.add(() => {
			throw new Error("gone");
		});
		tracker.add((signal) => void seen.push(signal));
		assert.doesNotThrow(() => tracker.killAllNow());
		assert.deepEqual(seen, ["SIGKILL"]);
	});
});

/** A stand-in for `process`: records listeners, lets a test fire them, and records exit codes. */
function fakeProcess(others: Record<string, number> = {}) {
	const listeners = new Map<string, Array<() => void>>();
	const exits: Array<number | undefined> = [];
	const proc = {
		on(event: string, listener: () => void) {
			listeners.set(event, [...(listeners.get(event) ?? []), listener]);
			return proc;
		},
		listenerCount: (event: string) => (listeners.get(event)?.length ?? 0) + (others[event] ?? 0),
		exit: (code?: number) => void exits.push(code),
	};
	return { proc: proc as unknown as ParentProcessLike, listeners, exits, fire: (event: string) => (listeners.get(event) ?? []).forEach((l) => l()) };
}

describe("installParentExitGuard: children do not outlive a parent that exits without session_shutdown", () => {
	/** A tracker with two children whose kills are recorded. */
	function tracked() {
		const tracker = createChildTracker();
		const kills: string[] = [];
		tracker.add((s) => void kills.push(`a:${s}`));
		tracker.add((s) => void kills.push(`b:${s}`));
		return { tracker, kills };
	}

	it("the process 'exit' event SIGKILLs every tracked child, synchronously", () => {
		const { tracker, kills } = tracked();
		const p = fakeProcess();
		installParentExitGuard(tracker, { processLike: p.proc });
		assert.equal(p.listeners.get("exit")?.length, 1);
		p.fire("exit");
		assert.deepEqual(kills, ["a:SIGKILL", "b:SIGKILL"]);
	});

	it("installing again (extension reloaded) adds no second listener, and the new tracker is covered too", () => {
		const first = tracked();
		const second = tracked();
		const p = fakeProcess();
		installParentExitGuard(first.tracker, { processLike: p.proc, signals: ["SIGHUP"] });
		installParentExitGuard(second.tracker, { processLike: p.proc, signals: ["SIGHUP"] });
		installParentExitGuard(second.tracker, { processLike: p.proc, signals: ["SIGHUP"] });
		assert.equal(p.listeners.get("exit")?.length, 1);
		assert.equal(p.listeners.get("SIGHUP")?.length, 1);
		p.fire("exit");
		assert.deepEqual(first.kills, ["a:SIGKILL", "b:SIGKILL"]);
		assert.deepEqual(second.kills, ["a:SIGKILL", "b:SIGKILL"]);
	});

	it("no signal listener is installed unless asked (Pi handles SIGTERM/SIGHUP itself)", () => {
		const p = fakeProcess();
		installParentExitGuard(createChildTracker(), { processLike: p.proc });
		assert.deepEqual([...p.listeners.keys()], ["exit"]);
	});

	it("a signal nobody else handles: kill the children, then exit with 128+signo", () => {
		const { tracker, kills } = tracked();
		const p = fakeProcess();
		installParentExitGuard(tracker, { processLike: p.proc, signals: ["SIGHUP", "SIGTERM"] });
		p.fire("SIGHUP");
		assert.deepEqual(kills, ["a:SIGKILL", "b:SIGKILL"]);
		assert.deepEqual(p.exits, [129]);
		p.fire("SIGTERM");
		assert.deepEqual(p.exits, [129, 143]);
	});

	it("a signal someone else handles: kill the children, do not exit (the other handler decides)", () => {
		const { tracker, kills } = tracked();
		const p = fakeProcess({ SIGTERM: 1 });
		installParentExitGuard(tracker, { processLike: p.proc, signals: ["SIGTERM"] });
		p.fire("SIGTERM");
		assert.deepEqual(kills, ["a:SIGKILL", "b:SIGKILL"]);
		assert.deepEqual(p.exits, []);
	});

	it("with nothing tracked, or a kill that throws, the handlers are safe", () => {
		const empty = fakeProcess();
		installParentExitGuard(createChildTracker(), { processLike: empty.proc, signals: ["SIGHUP"] });
		assert.doesNotThrow(() => empty.fire("exit"));
		assert.doesNotThrow(() => empty.fire("SIGHUP"));
		const tracker = createChildTracker();
		tracker.add(() => {
			throw new Error("gone");
		});
		const p = fakeProcess();
		installParentExitGuard(tracker, { processLike: p.proc, signals: ["SIGTERM"] });
		assert.doesNotThrow(() => p.fire("exit"));
		assert.doesNotThrow(() => p.fire("SIGTERM"));
		assert.deepEqual(p.exits, [143], "still exits after a kill that threw");
	});
});

// A child's bash tool runs its commands in their own process group, so the child's group kill misses them.
// Pids: 100 is this (parent) process in group 100; 4242 is the child (its own group); 4300 -> 4301 and 4400 are descendants in other groups.
const PS = [
	{ pid: 100, ppid: 1, pgid: 100 },
	{ pid: 4242, ppid: 100, pgid: 4242 },
	{ pid: 4300, ppid: 4242, pgid: 4300 }, // the bash tool's command, its own group
	{ pid: 4301, ppid: 4300, pgid: 4300 }, // its helper, same group
	{ pid: 4400, ppid: 4301, pgid: 4400 }, // a grandchild that started yet another group
	{ pid: 4500, ppid: 4242, pgid: 4242 }, // a plain child in the child's own group
	{ pid: 9000, ppid: 1, pgid: 9000 }, // unrelated
];

describe("process table helpers", () => {
	it("parseProcessList reads `pid ppid pgid` rows and skips anything else", () => {
		assert.deepEqual(parseProcessList("  1     0     1\n 20  1  20\nnot a row\n\n"), [{ pid: 1, ppid: 0, pgid: 1 }, { pid: 20, ppid: 1, pgid: 20 }]);
	});

	it("descendantTargets is bounded and cycle-safe, and refuses a root of 0, 1 or the parent itself", () => {
		const cycle = [{ pid: 100, ppid: 1, pgid: 100 }, { pid: 5, ppid: 6, pgid: 5 }, { pid: 6, ppid: 5, pgid: 6 }];
		assert.deepEqual(descendantTargets(5, cycle, 100).groups.map((g) => g.pgid), [6]);
		for (const root of [0, 1, 100, Number.NaN]) assert.deepEqual(descendantTargets(root, PS, 100), { groups: [], pids: [] });
		const wide = [{ pid: 100, ppid: 1, pgid: 100 }, ...Array.from({ length: 5000 }, (_, i) => ({ pid: 1000 + i, ppid: 50, pgid: 1000 + i }))];
		assert.ok(descendantTargets(50, wide, 100).groups.length <= 1001);
	});

	it("with the parent's group unknown, no group is trusted: descendants are signalled by pid", () => {
		assert.deepEqual(descendantTargets(4242, PS.filter((e) => e.pid !== 100), 100), { groups: [], pids: [4300, 4500, 4301, 4400] });
	});

	it("the default listing is the real process table: it holds this process, with its parent and group", () => {
		const me = listProcessesWithPs().find((e) => e.pid === process.pid);
		assert.equal(me?.ppid, process.ppid);
		assert.ok((me?.pgid ?? 0) > 1);
	});
});

describe("forced kills also reach the child's descendant process groups", () => {
	const forcedHarness = (over: Parameters<typeof harness>[0] = {}, list: () => Array<{ pid: number; ppid: number; pgid: number }> = () => PS) => {
		const groupKills: Array<[number, string]> = [];
		const pidKills: Array<[number, string]> = [];
		let listed = 0;
		const h = harness({
			...over,
			deps: {
				platform: "linux",
				killGroup: (pid, signal) => void groupKills.push([pid, signal]),
				killPid: (pid, signal) => void pidKills.push([pid, signal]),
				listProcesses: () => {
					listed++;
					return list();
				},
				...over.deps,
			},
		});
		return { h, groupKills, pidKills, listed: () => listed };
	};
	const sorted = (kills: Array<[number, string]>) => [...kills].sort(([a], [b]) => a - b);

	it("the SIGKILL after the grace also kills descendants' groups; the SIGTERM before it lists them but does not signal them", async () => {
		const controller = new AbortController();
		const { h, groupKills, pidKills, listed } = forcedHarness({ signal: controller.signal });
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		controller.abort();
		assert.deepEqual(groupKills, [[4242, "SIGTERM"]], "graceful: the child's group only, so it can clean up");
		assert.equal(listed(), 1, "listed while the child lives, since its death takes the parent links (#98)");
		// The grace ends seconds later, not in the abort's tick (whose listing every stop of that tick shares).
		await Promise.resolve();
		h.time.advance(KILL_GRACE_MS);
		assert.equal(listed(), 2, "a single child's own forced kill lists once more, for itself");
		assert.deepEqual(groupKills[1], [4242, "SIGKILL"], "the child's own group first");
		assert.deepEqual(sorted(groupKills.slice(2)), [[4300, "SIGKILL"], [4400, "SIGKILL"]]);
		assert.equal(groupKills.length, 4, "nothing unrelated, no duplicate of the child's group");
		assert.deepEqual(pidKills, []);
		proc.close(null);
		await assert.rejects(promise, /aborted/);
	});

	// #98: a child that dies on SIGTERM took its parent links with it; what it started in groups of their own was never listed, and outlived it.
	it("a child stopped with SIGTERM that exits: its descendants' groups get SIGKILL at once, its own group is left to the drain", async () => {
		const controller = new AbortController();
		const { h, groupKills, pidKills } = forcedHarness({ signal: controller.signal });
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		controller.abort();
		proc.emit("exit", null, "SIGTERM");
		assert.deepEqual(groupKills[0], [4242, "SIGTERM"]);
		assert.deepEqual(sorted(groupKills.slice(1)), [[4300, "SIGKILL"], [4400, "SIGKILL"]]);
		assert.deepEqual(pidKills, []);
		proc.close(null);
		await assert.rejects(promise, /aborted/);
	});

	// #98: `ps` gives up under load; one failed listing left the forced kill with the child's own group only.
	it("a listing that fails is taken once more, so the forced kill still reaches the descendants' groups", async () => {
		let calls = 0;
		const controller = new AbortController();
		const { h, groupKills } = forcedHarness({ signal: controller.signal }, () => {
			if (++calls % 2 === 1) throw new Error("ps timed out");
			return PS;
		});
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		controller.abort();
		h.time.advance(KILL_GRACE_MS);
		assert.deepEqual(sorted(groupKills.filter(([pid, s]) => s === "SIGKILL" && pid !== 4242)), [[4300, "SIGKILL"], [4400, "SIGKILL"]]);
		proc.close(null);
		await assert.rejects(promise, /aborted/);
	});

	// #98: listed in the child's own group, a descendant that then called setpgrp is reached by no group kill once the child is gone.
	it("a stopped child that settles: a descendant that left its group since the listing gets SIGKILL; one still in it is left alone", async () => {
		let table = PS;
		const controller = new AbortController();
		const { h, groupKills, pidKills } = forcedHarness({ signal: controller.signal }, () => table);
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		table = [...PS, { pid: 4501, ppid: 4242, pgid: 4242 }];
		controller.abort();
		// The child is gone; 4500 moved to a group of its own; 4501 still handles SIGTERM in the child's group.
		table = [{ pid: 100, ppid: 1, pgid: 100 }, { pid: 4500, ppid: 1, pgid: 4500 }, { pid: 4501, ppid: 1, pgid: 4242 }];
		proc.emit("exit", null, "SIGTERM");
		proc.close(null);
		await assert.rejects(promise, /aborted/);
		assert.ok(groupKills.some(([pid, s]) => pid === 4500 && s === "SIGKILL"), JSON.stringify(groupKills));
		assert.equal(groupKills.filter(([pid]) => pid === 4242).length, 1, "the child's group got only its SIGTERM");
		assert.deepEqual(pidKills, [], "4501 keeps its time to handle SIGTERM");
	});

	// #98 review A1: one abort stops every task of a launch in the same tick; each must not run its own blocking `ps`.
	it("stops in the same tick share one listing", async () => {
		let listed = 0;
		const list = () => {
			listed++;
			return [...PS, { pid: 5242, ppid: 100, pgid: 5242 }, { pid: 5300, ppid: 5242, pgid: 5300 }];
		};
		const controller = new AbortController();
		const groupKills: Array<[number, string]> = [];
		const deps = { platform: "linux" as const, listProcesses: list, killGroup: (pid: number, signal: NodeJS.Signals) => void groupKills.push([pid, signal]) };
		const a = harness({ signal: controller.signal, deps });
		const b = harness({ signal: controller.signal, deps });
		const pa = a.start();
		const pb = b.start();
		(await a.ready()).pid = 4242;
		(await b.ready()).pid = 5242;
		controller.abort();
		assert.equal(listed, 1);
		a.proc!.emit("exit", null, "SIGTERM");
		b.proc!.emit("exit", null, "SIGTERM");
		assert.deepEqual(sorted(groupKills.filter(([, s]) => s === "SIGKILL")), [[4300, "SIGKILL"], [4400, "SIGKILL"], [5300, "SIGKILL"]], "each child's own descendants, from the one listing");
		a.proc!.close(null);
		b.proc!.close(null);
		await assert.rejects(pa, /aborted/);
		await assert.rejects(pb, /aborted/);
	});

	// #98 review A4: the tracker's SIGTERM pass (session shutdown) lists too, so a child that dies on it does not leave its tool commands.
	it("a tracker SIGTERM pass lists the descendants; when the child exits, their groups get SIGKILL", async () => {
		const tracker = createChildTracker({ listProcesses: () => PS });
		const { h, groupKills } = forcedHarness({ deps: { tracker } });
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		tracker.killAll("SIGTERM");
		assert.deepEqual(groupKills, [[4242, "SIGTERM"]]);
		proc.emit("exit", null, "SIGTERM");
		assert.deepEqual(sorted(groupKills.slice(1)), [[4300, "SIGKILL"], [4400, "SIGKILL"]]);
		proc.close(null);
		await promise;
	});

	it("a child that ends by itself is not listed or signalled", async () => {
		const { h, groupKills, pidKills, listed } = forcedHarness();
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		proc.emit("exit", 0, null);
		proc.close(0);
		await promise;
		assert.deepEqual([groupKills, pidKills, listed()], [[], [], 0]);
	});

	it("the close-drain SIGKILL ends the child's own group only and lists no processes", async () => {
		const { h, groupKills, pidKills, listed } = forcedHarness();
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		proc.emit("exit", 0, null);
		h.time.advance(CLOSE_DRAIN_MS);
		await promise;
		assert.deepEqual(groupKills, [[4242, "SIGKILL"]]);
		assert.deepEqual(pidKills, []);
		assert.equal(listed(), 0, "no process listing after the child exited");
	});

	it("never signals pid/group 0 or 1, the parent's pid, or the parent's own group; a descendant in the parent's group is killed by pid", async () => {
		const hostile = [
			{ pid: 4242, ppid: 100, pgid: 4242 },
			{ pid: 100, ppid: 4242, pgid: 100 }, // the parent itself listed as a descendant (a bogus cycle)
			{ pid: 1, ppid: 4242, pgid: 1 },
			{ pid: 0, ppid: 4242, pgid: 0 },
			{ pid: 4600, ppid: 4242, pgid: 1 }, // group 1
			{ pid: 4601, ppid: 4242, pgid: 0 }, // group 0
			{ pid: 4602, ppid: 4242, pgid: 100 }, // in the parent's own group
			{ pid: 4700, ppid: 4242, pgid: 4700 }, // fine
		];
		const self = { pid: 100, ppid: 1, pgid: 100 };
		const controller = new AbortController();
		const { h, groupKills, pidKills } = forcedHarness({ signal: controller.signal }, () => [self, ...hostile]);
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		controller.abort();
		h.time.advance(KILL_GRACE_MS);
		proc.close(null);
		await assert.rejects(promise, /aborted/);
		assert.deepEqual(groupKills, [[4242, "SIGTERM"], [4242, "SIGKILL"], [4700, "SIGKILL"]]);
		assert.deepEqual(pidKills, [[4602, "SIGKILL"]], "only a pid, never the parent's group");
	});

	it("a process list that fails (throws, or is empty) falls back to the group kill and never throws", async () => {
		for (const list of [() => { throw new Error("ps: not found"); }, () => []]) {
			const controller = new AbortController();
			const { h, groupKills, pidKills } = forcedHarness({ signal: controller.signal }, list);
			const promise = h.start();
			const proc = await h.ready();
			proc.pid = 4242;
			controller.abort();
			h.time.advance(KILL_GRACE_MS);
			assert.deepEqual(groupKills, [[4242, "SIGTERM"], [4242, "SIGKILL"]]);
			assert.deepEqual(pidKills, []);
			proc.close(null);
			await assert.rejects(promise, /aborted/);
		}
	});

	it("win32 and a child without a pid skip the listing", async () => {
		for (const [platform, pid] of [["win32", 4242], ["linux", undefined]] as const) {
			const controller = new AbortController();
			const { h, listed } = forcedHarness({ signal: controller.signal, deps: { platform } });
			const promise = h.start();
			const proc = await h.ready();
			proc.pid = pid;
			controller.abort();
			h.time.advance(KILL_GRACE_MS);
			assert.equal(listed(), 0, platform);
			assert.deepEqual(proc.kills, ["SIGTERM", "SIGKILL"], platform);
			proc.close(null);
			await assert.rejects(promise, /aborted/);
		}
	});

	it("a tracker pass whose shared listing fails takes it once more", () => {
		let calls = 0;
		const tracker = createChildTracker({
			listProcesses: () => {
				if (++calls === 1) throw new Error("ps timed out");
				return PS;
			},
		});
		const seen: Array<readonly unknown[] | undefined> = [];
		tracker.add((_signal, processes) => void seen.push(processes));
		tracker.killAll("SIGKILL");
		assert.deepEqual(seen, [PS]);
	});

	it("tracker killAllNow and shutdown survivors kill the descendants' groups; shutdown's SIGTERM does not", async () => {
		const tracker = createChildTracker({ listProcesses: () => PS });
		const { h, groupKills, listed } = forcedHarness({ deps: { tracker } });
		const promise = h.start();
		const proc = await h.ready();
		proc.pid = 4242;
		const time = h.time;
		const down = tracker.shutdown({ graceMs: 6000, setTimer: time.setTimer, clearTimer: time.clearTimer });
		assert.deepEqual(groupKills, [[4242, "SIGTERM"]]);
		assert.equal(listed(), 0);
		time.advance(6000);
		await down;
		assert.deepEqual(sorted(groupKills.slice(1)), [[4242, "SIGKILL"], [4300, "SIGKILL"], [4400, "SIGKILL"]]);
		groupKills.length = 0;
		tracker.killAllNow();
		assert.deepEqual(sorted(groupKills), [[4242, "SIGKILL"], [4300, "SIGKILL"], [4400, "SIGKILL"]], "synchronously, in the exit handler");
		proc.close(null);
		await promise;
	});
});

describe("the shared process signaller", () => {
	const make = (overrides: Partial<Parameters<typeof createProcessSignaller>[0]> = {}) => {
		const calls: string[] = [];
		const signaller = createProcessSignaller({
			pid: () => 100,
			killSelf: (signal) => void calls.push(`self:${signal}`),
			killGroup: (pid, signal) => void calls.push(`group:${pid}:${signal}`),
			killPid: (pid, signal) => void calls.push(`pid:${pid}:${signal}`),
			listProcesses: () => [
				{ pid: 100, ppid: 50, pgid: 100 },
				{ pid: 200, ppid: 100, pgid: 200 },
				{ pid: 50, ppid: 1, pgid: 50 },
			],
			selfPid: 50,
			platform: "linux",
			...overrides,
		});
		return { signaller, calls };
	};

	it("signals the group, then SIGKILLs the listed descendants' groups", () => {
		const { signaller, calls } = make();
		signaller.signal("SIGKILL", signaller.descendants());
		assert.deepEqual(calls, ["group:100:SIGKILL", "group:200:SIGKILL"]);
	});

	it("signals the group only when no descendants are given; the process alone without a group", () => {
		const a = make();
		a.signaller.signal("SIGTERM");
		assert.deepEqual(a.calls, ["group:100:SIGTERM"]);
		const b = make({ platform: "win32" });
		b.signaller.signal("SIGTERM", b.signaller.descendants());
		assert.deepEqual(b.calls, ["self:SIGTERM"]);
		const c = make({ pid: () => undefined });
		c.signaller.signal("SIGTERM");
		assert.deepEqual(c.calls, ["self:SIGTERM"]);
	});

	it("falls back to pids when a descendant group cannot be signalled, and never throws", () => {
		const calls: string[] = [];
		const { signaller } = make({
			killGroup: (pid, signal) => {
				if (pid === 200) throw new Error("ESRCH");
				calls.push(`group:${pid}:${signal}`);
			},
			killPid: () => {
				throw new Error("ESRCH");
			},
		});
		signaller.signal("SIGKILL", signaller.descendants());
		assert.deepEqual(calls, ["group:100:SIGKILL"]);
	});

	it("killDescendants skips the process's own group when asked", () => {
		const { signaller, calls } = make();
		signaller.killDescendants({ groups: [{ pgid: 100, pids: [101] }, { pgid: 200, pids: [200] }], pids: [7] }, true);
		assert.deepEqual(calls, ["group:200:SIGKILL", "pid:7:SIGKILL"]);
	});

	it("a listing that fails twice means no descendants; one that fails once is taken again", () => {
		const { signaller } = make({
			listProcesses: () => {
				throw new Error("ps failed");
			},
		});
		assert.equal(signaller.descendants(), undefined);
		let calls = 0;
		const again = make({
			listProcesses: () => {
				if (++calls === 1) throw new Error("ps timed out");
				return [{ pid: 100, ppid: 50, pgid: 100 }, { pid: 200, ppid: 100, pgid: 200 }, { pid: 50, ppid: 1, pgid: 50 }];
			},
		});
		assert.deepEqual(again.signaller.descendants(), { groups: [{ pgid: 200, pids: [200] }], pids: [] });
	});

	it("killMovedOut: only listed own-group pids that moved, by their new group when they lead one; never the parent's group", () => {
		const { signaller, calls } = make({
			listProcesses: () => [
				{ pid: 50, ppid: 1, pgid: 50 },
				{ pid: 101, ppid: 1, pgid: 101 }, // moved, leads its group
				{ pid: 102, ppid: 1, pgid: 300 }, // moved into another's group
				{ pid: 103, ppid: 1, pgid: 100 }, // still in the own group
				{ pid: 104, ppid: 1, pgid: 50 }, // in the parent's group
				// 105 is gone
			],
		});
		signaller.killMovedOut({ groups: [{ pgid: 100, pids: [101, 102, 103, 104, 105] }, { pgid: 200, pids: [200] }], pids: [7] });
		assert.deepEqual(calls, ["group:101:SIGKILL", "pid:102:SIGKILL"]);
	});

	it("killMovedOut: a listing that fails kills every listed own-group pid", () => {
		const { signaller, calls } = make({
			listProcesses: () => {
				throw new Error("ps failed");
			},
		});
		signaller.killMovedOut({ groups: [{ pgid: 100, pids: [101, 102] }], pids: [] });
		assert.deepEqual(calls, ["pid:101:SIGKILL", "pid:102:SIGKILL"]);
	});

	it("mergeDescendantTargets joins two listings without repeats", () => {
		assert.equal(mergeDescendantTargets(undefined, undefined), undefined);
		const one = { groups: [{ pgid: 2, pids: [20] }], pids: [5] };
		assert.equal(mergeDescendantTargets(one, undefined), one);
		assert.deepEqual(mergeDescendantTargets(one, { groups: [{ pgid: 2, pids: [21] }, { pgid: 3, pids: [30] }], pids: [5, 6] }), { groups: [{ pgid: 2, pids: [20, 21] }, { pgid: 3, pids: [30] }], pids: [5, 6] });
	});
});

// A fake `pi --mode json`: the task is the last argv entry, events stream on stdout, and it exits when the run is over.
//  - ok:      answers the task, settles, and exits on its own
//  - hang:    starts the run and never finishes (abort test)
//  - stubborn: like hang, but ignores SIGTERM and starts a `sleep` in a process group of its own (as a bash tool does); its pid goes to FAKE_LOG
//  - polite:  like stubborn, but exits on SIGTERM (node's default), leaving its `sleep` behind
const REAL_FAKE_PI = `import * as fs from "node:fs";
import { spawn } from "node:child_process";
const line = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const mode = process.env.FAKE_MODE;
const finish = (text) => {
	line({ type: "agent_start" });
	line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], provider: "p", model: "m", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } });
	line({ type: "agent_end", messages: [], willRetry: false });
	line({ type: "agent_settled", aborted: false });
};
line({ type: "session", version: 3, id: "s", timestamp: "t", cwd: process.cwd() });
const task = process.argv.at(-1);
if (process.argv.at(-2) !== "--" || !task.startsWith("## Task")) process.exit(3);
if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "stubborn" || mode === "polite") {
	if (mode === "stubborn") process.on("SIGTERM", () => {});
	const tool = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
	tool.unref();
	fs.writeFileSync(process.env.FAKE_LOG, String(tool.pid));
	setInterval(() => {}, 1000);
} else finish("real child answer");
`;

function startRealChild(mode: string, signal?: AbortSignal, spawn?: any, extraEnv: Record<string, string> = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "brigadev-real-spawn-"));
	const tmpRoot = path.join(root, "tmp");
	const docs = path.join(root, "docs");
	const cwd = path.join(root, "proj");
	const scripts = path.join(root, "scripts");
	for (const d of [tmpRoot, docs, cwd, scripts]) fs.mkdirSync(d);
	const fakePi = path.join(scripts, "fakepi.mjs");
	fs.writeFileSync(fakePi, REAL_FAKE_PI);
	const options: RunOptions = {
		cwd,
		agent: { name: "scout", description: "d", writer: false, systemPrompt: "sys", source: "package", filePath: "/a.md" } as any,
		request: { agent: "scout", task: "t", reason: "r" },
		taskText: "## Task\nt",
		route: { model: "p/m", modelSource: "definition", thinkingSource: "definition" } as any,
		routeLabel: "definition",
		price: () => undefined,
		signal,
		onUpdate: () => {},
	};
	const p = runChild(options, { ...(spawn ? { spawn } : {}), piInvocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }), env: { PATH: process.env.PATH, FAKE_MODE: mode, FAKE_LOG: path.join(root, "tool-pid"), ...extraEnv }, tmpRoot, docsDir: () => docs });
	p.catch(() => undefined);
	return { p, tmpRoot, docs, root };
}

describe("runChild with a real child process (default node spawn)", () => {
	it("a real child is folded, its folder saved, the temp dir removed", async () => {
		const { p, tmpRoot, docs, root } = startRealChild("ok");
		const r = await p;
		assert.equal(r.exitCode, 0);
		assert.equal(r.messages.length, 1);
		assert.ok(r.artifactsDir?.startsWith(docs));
		assert.deepEqual(fs.readdirSync(r.artifactsDir!).sort(), ["result.json", "task.md", "transcript.json"]);
		assert.deepEqual(fs.readdirSync(tmpRoot), []);
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("aborting a running child rejects after SIGTERM and still saves the folder", async () => {
		const ac = new AbortController();
		const { p, tmpRoot, docs, root } = startRealChild("hang", ac.signal);
		setTimeout(() => ac.abort(), 300);
		const t0 = Date.now();
		await assert.rejects(p, /Subagent was aborted/);
		assert.ok(Date.now() - t0 < 4000);
		assert.equal(fs.readdirSync(path.join(docs, "runs")).length, 1);
		assert.deepEqual(fs.readdirSync(tmpRoot), []);
		fs.rmSync(root, { recursive: true, force: true });
	});

	for (const [mode, label] of [
		["stubborn", "a child that ignores SIGTERM is SIGKILLed after the grace and so is its tool command in another process group"],
		["polite", "#98: a child that exits on SIGTERM does not leave its tool command in another process group running"],
	] as const)
	it(label, { timeout: 20_000, skip: process.platform === "win32" }, async () => {
		const ac = new AbortController();
		const { p, root } = startRealChild(mode, ac.signal);
		const pidFile = path.join(root, "tool-pid");
		let toolPid = 0;
		try {
			for (let i = 0; i < 100 && !toolPid; i++) {
				await new Promise((resolve) => setTimeout(resolve, 50));
				toolPid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : 0);
			}
			assert.ok(toolPid > 1, "the child started its tool command");
			ac.abort();
			await assert.rejects(p, /Subagent was aborted/);
			const alive = () => {
				try {
					process.kill(toolPid, 0);
					return true;
				} catch {
					return false;
				}
			};
			for (let i = 0; i < 200 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(alive(), false, "the tool command died with the stop");
		} finally {
			if (toolPid > 1) {
				try {
					process.kill(toolPid, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("a silent real child is stopped by the stall watchdog, the only timer", { timeout: 15_000 }, async () => {
		const { p, root } = startRealChild("hang", undefined, undefined, { BRIGADEV_STALL_TIMEOUT_MS: "600" });
		const r = await p;
		assert.equal(r.stopReason, "error");
		assert.match(r.errorMessage ?? "", /^stalled for /);
		assert.ok(r.exitCode > 0);
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("a spawn that throws synchronously rejects, removes the temp dir, and saves the folder", async () => {
		const { p, tmpRoot, docs, root } = startRealChild("ok", undefined, () => {
			throw new Error("EAGAIN spawn");
		});
		await assert.rejects(p, /EAGAIN spawn/);
		assert.deepEqual(fs.readdirSync(tmpRoot), []);
		assert.equal(fs.readdirSync(path.join(docs, "runs")).length, 1);
		fs.rmSync(root, { recursive: true, force: true });
	});
});
