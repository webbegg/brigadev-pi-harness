import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bridgeHooksStatus, patchBridgeHooks } from "../lib/bridge-hooks.ts";

// The provider-path settings block of pi-claude-bridge 0.10.0, verbatim.
const UPSTREAM = `			settings: {
				...claudeCodeSettings(providerSettings),
				claudeMdExcludes: CLAUDE_MD_EXCLUDES,
				includeGitInstructions: false,
			},
			systemPrompt: {`;

// pi-claude-bridge 0.12.0 adds outputStyle after includeGitInstructions, verbatim.
const UPSTREAM_0_12 = `			settings: {
				...claudeCodeSettings(providerSettings),
				claudeMdExcludes: CLAUDE_MD_EXCLUDES,
				includeGitInstructions: false,
				// A user's output style is persona text written for standalone Claude Code; pi owns the persona here.
				outputStyle: "default",
			},
			systemPrompt: {`;

describe("bridge hooks patch", () => {
	it("reports an unpatched bridge as leaking hooks", () => {
		assert.equal(bridgeHooksStatus(UPSTREAM), "hooks-enabled");
	});

	it("adds disableAllHooks to the provider settings block", () => {
		const result = patchBridgeHooks(UPSTREAM);
		assert.equal(result.status, "patched");
		assert.match(result.source, /includeGitInstructions: false,\n\t\t\t\tdisableAllHooks: true, \/\/ brigadev: Claude Code hooks off for Pi turns\n\t\t\t},/);
		assert.equal(bridgeHooksStatus(result.source), "hooks-disabled");
	});

	it("is idempotent", () => {
		const once = patchBridgeHooks(UPSTREAM).source;
		const twice = patchBridgeHooks(once);
		assert.equal(twice.status, "already-patched");
		assert.equal(twice.source, once);
	});

	it("recognizes and patches the 0.12.0 settings block", () => {
		assert.equal(bridgeHooksStatus(UPSTREAM_0_12), "hooks-enabled");
		const result = patchBridgeHooks(UPSTREAM_0_12);
		assert.equal(result.status, "patched");
		assert.match(result.source, /includeGitInstructions: false,\n\t\t\t\tdisableAllHooks: true, \/\/ brigadev: Claude Code hooks off for Pi turns\n\t\t\t\t\/\/ A user's output style/);
		assert.equal(bridgeHooksStatus(result.source), "hooks-disabled");
	});

	it("patches the 0.10.0 block byte-exactly (unchanged from the closing-brace anchor)", () => {
		const expected = UPSTREAM.replace(
			"includeGitInstructions: false,\n",
			"includeGitInstructions: false,\n\t\t\t\tdisableAllHooks: true, // brigadev: Claude Code hooks off for Pi turns\n",
		);
		assert.equal(patchBridgeHooks(UPSTREAM).source, expected);
	});

	it("is idempotent on the 0.12.0 block", () => {
		const once = patchBridgeHooks(UPSTREAM_0_12).source;
		const again = patchBridgeHooks(once);
		assert.equal(again.status, "already-patched");
		assert.equal(again.source, once);
	});

	it("refuses the bare includeGitInstructions fragment without the settings head", () => {
		const fragment = "\t\t\t\tincludeGitInstructions: false,\n\t\t\t},";
		assert.equal(bridgeHooksStatus(fragment), "unrecognized");
		assert.equal(patchBridgeHooks(fragment).source, fragment);
	});

	it("refuses CRLF and space-indented variants", () => {
		for (const v of [UPSTREAM_0_12.replace(/\n/g, "\r\n"), UPSTREAM_0_12.replace(/\t/g, "  ")]) {
			assert.equal(patchBridgeHooks(v).status, "unrecognized");
		}
	});

	it("refuses a source where the settings block appears more than once", () => {
		const twice = `${UPSTREAM}\n${UPSTREAM}`;
		assert.equal(bridgeHooksStatus(twice), "unrecognized");
		assert.equal(patchBridgeHooks(twice).source, twice);
	});

	it("refuses a source it does not recognize", () => {
		const changed = UPSTREAM.replace("includeGitInstructions: false,", "includeGitInstructions: true,");
		assert.equal(bridgeHooksStatus(changed), "unrecognized");
		const result = patchBridgeHooks(changed);
		assert.equal(result.status, "unrecognized");
		assert.equal(result.source, changed);
	});

	it("respects an upstream version that already disables hooks", () => {
		const upstreamFix = UPSTREAM.replace("includeGitInstructions: false,", "includeGitInstructions: false,\n\t\t\t\tdisableAllHooks: providerSettings.disableHooks !== false,");
		assert.equal(bridgeHooksStatus(upstreamFix), "hooks-disabled");
		assert.equal(patchBridgeHooks(upstreamFix).status, "already-patched");
	});
});
