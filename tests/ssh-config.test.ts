import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sshEnvReason, sshHost, sshProgramReason, type SshConfigFs } from "../lib/ssh-config.ts";

const HOME = "/home/u";

/** A file system holding `files` (path → text); a directory lists the files directly inside it. */
function fs(files: Record<string, string>, unreadable: string[] = []): SshConfigFs {
	return {
		home: HOME,
		readFile: (path) => {
			if (unreadable.includes(path)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			return files[path];
		},
		listDir: (path) => {
			const names = Object.keys(files)
				.filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes("/"))
				.map((file) => file.slice(path.length + 1));
			return names.length > 0 ? names : undefined;
		},
	};
}

const user = (text: string, more: Record<string, string> = {}) => fs({ [`${HOME}/.ssh/config`]: text, ...more });

describe("ssh host of a git push URL", () => {
	it("reads the host of ssh URLs and scp-like addresses", () => {
		assert.equal(sshHost("git@github.com:org/r.git"), "github.com");
		assert.equal(sshHost("github.com:org/r.git"), "github.com");
		assert.equal(sshHost("ssh://git@GitHub.com:2222/org/r.git"), "github.com");
		assert.equal(sshHost("git+ssh://host.example/r"), "host.example");
		assert.equal(sshHost("ssh+git://u@host.example/r"), "host.example");
		assert.equal(sshHost("git@[::1]:r.git"), "::1");
		assert.equal(sshHost("ssh://[::1]:22/r"), "::1");
	});

	it("reads the host git connects to, or none when it may differ (review of #96)", () => {
		assert.equal(sshHost("a:b@evil:repo"), "a", "git takes the host before the first colon");
		assert.equal(sshHost("ssh://git@evil%2Eexample/x"), undefined, "git decodes % escapes");
		assert.equal(sshHost("ssh://[git@evil:22]/x"), undefined);
		assert.equal(sshHost("[git@evil]:x"), undefined);
		// git takes `host:port` in brackets as the host and a port: ssh reads its config for `evil`, not `evil:2222`.
		assert.equal(sshHost("[evil:2222]:x"), undefined);
		assert.equal(sshHost("ssh://[evil:2222]/x"), undefined);
	});

	it("is null for transports that do not use ssh", () => {
		for (const url of ["https://github.com/o/r.git", "http://h/r", "git://h/r", "file:///tmp/r", "/tmp/r", "./r"]) assert.equal(sshHost(url), null, url);
	});
});

describe("ssh environment: a program ssh runs", () => {
	it("finds a security key library, or an askpass ssh would run without a tty", () => {
		assert.equal(sshEnvReason({}), undefined);
		assert.equal(sshEnvReason({ SSH_ASKPASS: "/usr/lib/ssh/ssh-askpass" }), undefined);
		assert.match(sshEnvReason({ SSH_ASKPASS: "./x", DISPLAY: ":0" }) ?? "", /SSH_ASKPASS/);
		assert.match(sshEnvReason({ SSH_ASKPASS: "./x", SSH_ASKPASS_REQUIRE: "force" }) ?? "", /SSH_ASKPASS/);
		assert.match(sshEnvReason({ SSH_SK_PROVIDER: "./x.so" }) ?? "", /SSH_SK_PROVIDER/);
	});
});

describe("ssh config: a program ssh runs for the host", () => {
	it("finds none in an empty or plain config", () => {
		assert.equal(sshProgramReason("github.com", fs({})), undefined);
		assert.equal(sshProgramReason("github.com", user("Host *\n  AddKeysToAgent yes\n  IdentityFile ~/.ssh/id_ed25519\n")), undefined);
	});

	it("finds a ProxyCommand, LocalCommand, KnownHostsCommand, ProxyJump or provider for a host that matches", () => {
		for (const line of ["ProxyCommand nc %h %p", "LocalCommand ./x", "KnownHostsCommand ./x", "ProxyJump bastion", "PKCS11Provider /tmp/x.so", "SecurityKeyProvider /tmp/x.so", "proxycommand=./x", "ProxyCommand = ./x"]) {
			assert.match(sshProgramReason("github.com", user(`Host github.com\n  ${line}\n`)) ?? "", /github\.com/, line);
			assert.match(sshProgramReason("github.com", user(`${line}\n`)) ?? "", /./, `${line} before any Host`);
		}
	});

	it("ignores them for a host that does not match, and accepts none", () => {
		assert.equal(sshProgramReason("github.com", user("Host orb *.internal\n  ProxyCommand ./orb\n")), undefined);
		assert.equal(sshProgramReason("github.com", user("Host * !github.com\n  ProxyCommand ./x\n")), undefined);
		assert.equal(sshProgramReason("github.com", user("Host github.com\n  ProxyCommand none\n  ProxyJump none\n")), undefined);
		assert.match(sshProgramReason("github.com", user("Host *.com\n  ProxyCommand ./x\n")) ?? "", /ProxyCommand/);
		assert.match(sshProgramReason("github.com", user("Host git?ub.com\n  ProxyCommand ./x\n")) ?? "", /ProxyCommand/);
		assert.match(sshProgramReason("github.com", user("Host orb\n  User x\nHost GitHub.com\n  ProxyCommand ./x\n")) ?? "", /ProxyCommand/);
		assert.equal(sshProgramReason("github.com", user("# ProxyCommand ./x\nHost x\n  ProxyCommand ./x # github.com\n")), undefined);
	});

	it("finds any Match exec, which ssh runs while it reads the config, even for a block that cannot apply", () => {
		assert.match(sshProgramReason("github.com", user('Match exec "test -f /tmp/x"\n  User x\n')) ?? "", /Match exec/);
		assert.match(sshProgramReason("github.com", user("Host other\n  User y\nMatch host other !exec ./x\n")) ?? "", /Match exec/);
		assert.match(sshProgramReason("github.com", user("Match host=other exec=./x\n")) ?? "", /Match exec/);
	});

	it("takes what a Match block sets as applying, unless it is Match all", () => {
		assert.match(sshProgramReason("github.com", user("Match host other\n  ProxyCommand ./x\n")) ?? "", /ProxyCommand/);
		assert.match(sshProgramReason("github.com", user("Match all\n  ProxyCommand ./x\n")) ?? "", /ProxyCommand/);
		assert.equal(sshProgramReason("github.com", user("Match all\n  User x\n")), undefined);
	});

	it("finds a canonicalized host name or Match final, which make ssh read the config again for another name", () => {
		assert.match(sshProgramReason("github.com", user("CanonicalizeHostname yes\n")) ?? "", /CanonicalizeHostname/);
		assert.match(sshProgramReason("github.com", user("Host github.com\n Hostname gh-proxy\nHost gh-proxy\n ProxyCommand ./x\nMatch final\n")) ?? "", /Match final/);
		assert.match(sshProgramReason("github.com", user("Match canonical host x\n")) ?? "", /Match canonical/);
		assert.equal(sshProgramReason("github.com", user("CanonicalizeHostname no\n")), undefined);
	});

	it("reads the system config and follows Include, relative to ~/.ssh or /etc/ssh, with a wildcard in the file name", () => {
		assert.match(sshProgramReason("github.com", fs({ "/etc/ssh/ssh_config": "Host *\n  ProxyCommand ./x\n" })) ?? "", /\/etc\/ssh\/ssh_config/);
		const system = { "/etc/ssh/ssh_config": "Include /etc/ssh/ssh_config.d/*\n", "/etc/ssh/ssh_config.d/100-macos.conf": "Host *\n  SendEnv LANG\n" };
		assert.equal(sshProgramReason("github.com", fs(system)), undefined);
		assert.match(sshProgramReason("github.com", fs({ ...system, "/etc/ssh/ssh_config.d/200-x.conf": "ProxyCommand ./x\n" })) ?? "", /200-x\.conf/);
		assert.match(sshProgramReason("github.com", user("Include extra\n", { [`${HOME}/.ssh/extra`]: "ProxyCommand ./x\n" })) ?? "", /extra/);
		assert.match(sshProgramReason("github.com", user("Include ~/.orbstack/ssh/config\n", { [`${HOME}/.orbstack/ssh/config`]: "Host *\n  ProxyCommand ./x\n" })) ?? "", /orbstack/);
		assert.match(sshProgramReason("github.com", user("Include conf.d/*.conf\n", { [`${HOME}/.ssh/conf.d/a.conf`]: "ProxyCommand ./x\n" })) ?? "", /a\.conf/);
		assert.equal(sshProgramReason("github.com", user("Include missing conf.d/*\n")), undefined);
	});

	it("reads an included file under the block that includes it", () => {
		const more = { [`${HOME}/.ssh/orb`]: "ProxyCommand ./orb\nHost github.com\n  ProxyCommand ./x\n" };
		assert.equal(sshProgramReason("github.com", user("Host orb\n  Include orb\n", { [`${HOME}/.ssh/orb`]: "ProxyCommand ./orb\n" })), undefined);
		// ssh never matches a Host line in a file included from a block that does not apply.
		assert.equal(sshProgramReason("github.com", user("Host orb\n  Include orb\n", more)), undefined);
		// After the include, the including block's state is back.
		assert.match(sshProgramReason("github.com", user("Host github.com\n  Include orb2\n  ProxyCommand ./x\n", { [`${HOME}/.ssh/orb2`]: "Host other\n" })) ?? "", /ProxyCommand/);
		// A Match exec in a file included from a block that does not apply still runs.
		assert.match(sshProgramReason("github.com", user("Host orb\n  Include m\n", { [`${HOME}/.ssh/m`]: "Match exec ./x\n" })) ?? "", /Match exec/);
	});

	it("finds an XAuthLocation, reads a line only up to a NUL, and takes SecurityKeyProvider internal as no program", () => {
		assert.match(sshProgramReason("github.com", user("XAuthLocation ./x\n")) ?? "", /XAuthLocation/);
		assert.match(sshProgramReason("github.com", user("Host github.com\0junk\n ProxyCommand ./x\n")) ?? "", /ProxyCommand/);
		assert.equal(sshProgramReason("github.com", user("SecurityKeyProvider internal\n")), undefined);
	});

	it("reads the system config of a Homebrew ssh too, and every home it is given", () => {
		assert.match(sshProgramReason("github.com", fs({ "/opt/homebrew/etc/ssh/ssh_config": "ProxyCommand ./x\n" })) ?? "", /homebrew/);
		assert.match(sshProgramReason("github.com", fs({ "/usr/local/etc/ssh/ssh_config": "ProxyCommand ./x\n" })) ?? "", /usr\/local/);
		assert.match(sshProgramReason("github.com", fs({ "/Users/u/.ssh/config": "ProxyCommand ./x\n" }), ["/Users/u"]) ?? "", /\/Users\/u/);
		const systemHome = { "/opt/homebrew/etc/ssh/ssh_config": "Include ~/extra\n", "/Users/u/extra": "ProxyCommand ./x\n" };
		assert.match(sshProgramReason("github.com", fs(systemHome), [HOME, "/Users/u"]) ?? "", /\/Users\/u\/extra/, "a system ~/ Include, read for each home");
	});

	it("matches dotfiles only for a pattern that starts with a dot, and fails closed on ~user and too many files", () => {
		const dot = { [`${HOME}/.ssh/d/.hidden`]: "ProxyCommand ./x\n" };
		assert.equal(sshProgramReason("github.com", user("Include d/*\n", dot)), undefined);
		assert.match(sshProgramReason("github.com", user("Include d/.*\n", dot)) ?? "", /hidden/);
		assert.match(sshProgramReason("github.com", user("Include ~bob/x\n")) ?? "", /~bob/);
		const many: Record<string, string> = {};
		for (let i = 0; i < 300; i++) many[`${HOME}/.ssh/d/${i}`] = "User x\n";
		assert.match(sshProgramReason("github.com", user("Include d/*\n", many)) ?? "", /too many/);
	});

	it("fails closed on what it cannot read: an unreadable file, a wildcard in a folder, a token or variable, an Include loop", () => {
		assert.match(sshProgramReason("github.com", fs({ [`${HOME}/.ssh/config`]: "" }, [`${HOME}/.ssh/config`])) ?? "", /cannot read/);
		assert.match(sshProgramReason("github.com", user("Include */config\n")) ?? "", /Include/);
		assert.match(sshProgramReason("github.com", user("Include ${X}/config\n")) ?? "", /Include/);
		assert.match(sshProgramReason("github.com", user("Include %d/x\n")) ?? "", /Include/);
		assert.match(sshProgramReason("github.com", user("Include config\n")) ?? "", /Include/);
	});
});
