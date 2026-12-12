import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(REPO, "bin", "brigadev.mjs");

/** A stub Pi that records its argv and env, then exits with STUB_EXIT or waits to be signalled. */
const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.STUB_RECORD + ".tmp", JSON.stringify({ argv: process.argv.slice(2), env: process.env, pid: process.pid }));
fs.renameSync(process.env.STUB_RECORD + ".tmp", process.env.STUB_RECORD);
if (process.env.STUB_EXIT !== undefined) process.exit(Number(process.env.STUB_EXIT));
setInterval(() => {}, 1000);
`;

function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "brigadev-bin-"));
	const home = join(root, "home");
	mkdirSync(home);
	const stub = join(root, "pi.cjs");
	writeFileSync(stub, STUB);
	chmodSync(stub, 0o755);
	const record = join(root, "record.json");
	const env = { PATH: process.env.PATH ?? "", HOME: home, BRIGADEV_HOME: join(root, "brigadev"), BRIGADEV_PI: stub, STUB_RECORD: record };
	return { root, home, stub, record, env };
}

/** Launchers still running when a test ends (a failed assertion before its kill): SIGKILL them and their stub Pi. */
const running = new Set<{ child: ReturnType<typeof spawn>; record: string }>();
afterEach(() => {
	for (const entry of running) {
		try {
			const pid = JSON.parse(readFileSync(entry.record, "utf8")).pid;
			if (typeof pid === "number") process.kill(pid, "SIGKILL");
		} catch {
			// no record, or the stub already exited
		}
		entry.child.kill("SIGKILL");
	}
	running.clear();
});

function start(args: string[], env: NodeJS.ProcessEnv) {
	const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
	const entry = { child, record: env.STUB_RECORD ?? "" };
	running.add(entry);
	child.on("exit", () => running.delete(entry));
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((res) => child.on("exit", (code, signal) => res({ code, signal, stderr })));
	return { child, done };
}

async function waitFor(path: string): Promise<void> {
	for (let i = 0; i < 200 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 25));
	assert.ok(existsSync(path), `${path} never appeared`);
}

describe("bin/brigadev.mjs (S6)", () => {
	it("runs Pi with -e, the home, and the injection flag, and passes its exit code", async () => {
		const s = sandbox();
		const { done } = start(["-p", "hi"], { ...s.env, STUB_EXIT: "7" });
		const result = await done;
		assert.equal(result.code, 7);
		const recorded = JSON.parse(readFileSync(s.record, "utf8"));
		assert.deepEqual(recorded.argv, ["-e", REPO, "-p", "hi"]);
		assert.equal(recorded.env.PI_CODING_AGENT_DIR, join(s.root, "brigadev", ".launcher", "agent"));
		assert.equal(recorded.env.BRIGADEV_LAUNCHER_PACKAGE, REPO);
	});

	for (const [signal, number] of [["SIGTERM", 15], ["SIGHUP", 1]] as const) {
		it(`forwards ${signal} and exits 128 + ${number}`, async () => {
			const s = sandbox();
			const { child, done } = start([], s.env);
			await waitFor(s.record);
			child.kill(signal);
			assert.equal((await done).code, 128 + number);
		});
	}

	it("ignores a SIGINT sent only to the launcher: Pi keeps running", async () => {
		const s = sandbox();
		const { child, done } = start([], s.env);
		await waitFor(s.record);
		child.kill("SIGINT");
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(child.exitCode, null, "the launcher is still running");
		child.kill("SIGTERM");
		assert.equal((await done).code, 143);
	});

	it("exits 1 naming the Pi command when spawning it fails", async () => {
		const s = sandbox();
		const broken = join(s.root, "broken-pi");
		writeFileSync(broken, "#!/nonexistent/interpreter\n");
		chmodSync(broken, 0o755);
		const result = await start([], { ...s.env, BRIGADEV_PI: broken }).done;
		assert.equal(result.code, 1);
		assert.ok(result.stderr.includes(broken), result.stderr);
	});

	it("exits with the launcher's own code for usage errors", async () => {
		const s = sandbox();
		assert.equal((await start(["--link", "--isolated"], s.env).done).code, 2);
	});
});
