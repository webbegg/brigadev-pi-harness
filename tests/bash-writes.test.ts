import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractWriteTargets, writesOutsideSurfaces } from "../lib/bash-writes.ts";

const CWD = "/proj";
const targets = (command: string, cwd: string = CWD) => extractWriteTargets(command, cwd);

describe("bash write targets: redirections", () => {
	it("finds >, >>, >| and &> targets", () => {
		assert.deepEqual(targets("echo hi > a.txt"), ["/proj/a.txt"]);
		assert.deepEqual(targets("echo hi >> a.txt"), ["/proj/a.txt"]);
		assert.deepEqual(targets("echo hi >| a.txt"), ["/proj/a.txt"]);
		assert.deepEqual(targets("make &> build.log"), ["/proj/build.log"]);
		assert.deepEqual(targets("echo hi >a.txt"), ["/proj/a.txt"]);
	});

	it("finds fd-prefixed redirections with a file target", () => {
		assert.deepEqual(targets("cmd 2> err.log"), ["/proj/err.log"]);
		assert.deepEqual(targets("cmd 1>out.log 2>err.log"), ["/proj/out.log", "/proj/err.log"]);
	});

	it("finds writes inside a quoted $(…) and backticks, which bash runs (#117)", () => {
		assert.deepEqual(targets('echo "$(touch a.txt)"'), ["/proj/a.txt"]);
		assert.deepEqual(targets('echo "$(echo hi > a.txt)"'), ["/proj/a.txt"]);
		assert.deepEqual(targets('echo "`cp src a.txt`"'), ["/proj/a.txt"]);
		assert.deepEqual(targets("echo `touch a.txt`"), ["/proj/a.txt"]);
		assert.deepEqual(targets('echo "$(echo "$(touch a.txt)")"'), ["/proj/a.txt"]);
	});

	it("finds a redirection that has no command", () => {
		assert.deepEqual(targets("> empty.txt"), ["/proj/empty.txt"]);
	});

	it("finds cat heredocs written to a file and ignores the body", () => {
		const command = "cat > src/a.ts <<'EOF'\necho x > not-a-target.txt\nEOF";
		assert.deepEqual(targets(command), ["/proj/src/a.ts"]);
	});

	it("ignores descriptor duplication, /dev sinks and quoted operators", () => {
		assert.deepEqual(targets("npm test 2>&1"), []);
		assert.deepEqual(targets("cmd >&2"), []);
		assert.deepEqual(targets("cmd > /dev/null 2>&1"), []);
		assert.deepEqual(targets("cmd &> /dev/null"), []);
		assert.deepEqual(targets("cmd > /dev/stdout"), []);
		assert.deepEqual(targets("cmd 2> /dev/stderr"), []);
		assert.deepEqual(targets('grep ">" src/a.ts'), []);
		assert.deepEqual(targets("awk '$1 > 3' data.txt"), []);
		assert.deepEqual(targets("echo a\\>b"), []);
	});

	it("handles quoted targets with spaces", () => {
		assert.deepEqual(targets('echo hi > "my file.txt"'), ["/proj/my file.txt"]);
	});

	it("skips variable, substitution and glob targets", () => {
		assert.deepEqual(targets('echo hi > "$F"'), []);
		assert.deepEqual(targets("echo hi > $(mktemp)"), []);
		assert.deepEqual(targets("echo hi > `mktemp`"), []);
		assert.deepEqual(targets("echo hi > out*.txt"), []);
	});

	it("keeps absolute targets as they are, including scratch dirs", () => {
		assert.deepEqual(targets("grep -rn x src > /tmp/out"), ["/tmp/out"]);
		assert.deepEqual(targets("echo hi > ~/x.txt").length, 1);
	});
});

describe("bash write targets: commands", () => {
	it("tee, with and without -a", () => {
		assert.deepEqual(targets("echo x | tee a.txt b.txt"), ["/proj/a.txt", "/proj/b.txt"]);
		assert.deepEqual(targets("echo x | tee -a log.txt"), ["/proj/log.txt"]);
		assert.deepEqual(targets("echo x | tee"), []);
	});

	it("an input redirection is read, not written: tee's < operand is no target", () => {
		assert.deepEqual(targets("tee f < /dev/null"), ["/proj/f"]);
		assert.deepEqual(targets("tee f <in.txt"), ["/proj/f"]);
		assert.deepEqual(targets("tee f 0< in.txt"), ["/proj/f"]);
		assert.deepEqual(targets("tee f <<< hello"), ["/proj/f"]);
		assert.deepEqual(targets("tee f <> g"), ["/proj/g", "/proj/f"], "<> opens g for writing");
		assert.deepEqual(targets("cp a b < /dev/null"), ["/proj/b"]);
	});

	it("an unquoted < ends the word before it: the file in front is written, under its own name", () => {
		assert.deepEqual(targets("echo x >/etc/zz</dev/null"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee /etc/zz</dev/null"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee -a /etc/zz<<<y"), ["/etc/zz"]);
	});

	it("a quoted or escaped < is a file name, and the word after it is still written", () => {
		assert.deepEqual(targets("echo x | tee '<' /etc/zz"), ["/proj/<", "/etc/zz"]);
		assert.deepEqual(targets("echo x | tee \\< /etc/zz"), ["/proj/<", "/etc/zz"]);
		assert.deepEqual(targets('echo x | tee "<in" /etc/zz'), ["/proj/<in", "/etc/zz"]);
		assert.deepEqual(targets("echo x | tee '1'</dev/null"), ["/proj/1"], "a quoted digit is a file, not a descriptor");
	});

	it("a substitution does not end the command: the words after its ) are still its targets", () => {
		assert.deepEqual(targets("echo x | tee <(true) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee >(cat) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee $(echo a) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee <(a) b <(c) d"), ["/proj/b", "/proj/d"]);
		assert.deepEqual(targets("echo x | tee $(echo $(x)) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("cp a $(x) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee >(cat > /etc/a) /etc/b"), ["/etc/a", "/etc/b"], "what the substitution writes counts too");
		assert.deepEqual(targets("cd /etc && tee <(cd /tmp) zz"), ["/etc/zz"], "a cd inside the substitution ends at its )");
		assert.deepEqual(targets("tee $(pwd)/x /etc/zz"), ["/etc/zz"], "the rest of the substitution's word is not a target of its own");
		assert.deepEqual(targets("(cd /tmp; ls) && tee zz"), ["/proj/zz"], "a subshell is not a substitution");
	});

	it("a substitution before the command name: the words after it are still read as a command (verify B1)", () => {
		for (const command of ["$(true) tee /etc/zz", "nice $(true) tee /etc/zz", "sudo $(true) tee /etc/zz", "echo x | $(true) tee /etc/zz", "echo x | command $(true) tee -a /etc/zz", "if true; then $(true) tee /etc/zz; fi"]) {
			assert.ok(targets(command).includes("/etc/zz"), command);
		}
	});

	it("an escaped backslash before $( leaves the $( unquoted (verify B2)", () => {
		assert.deepEqual(targets("echo x | tee \\\\$(true) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee a\\\\$(true) /etc/zz"), ["/etc/zz"]);
	});

	it("a case pattern ) inside a substitution does not close it (verify B3)", () => {
		assert.deepEqual(targets("echo x | tee $(case a in a) :;; esac) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee <(case a in a) :;; esac) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee $(case a in (a) :;; esac) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee $(case a in a) case b in b) :;; esac;; esac) /etc/zz"), ["/etc/zz"], "nested case");
		assert.deepEqual(targets("case a in a) tee /etc/zz;; esac"), ["/etc/zz"], "a case outside a substitution is read as before");
		assert.deepEqual(targets("echo x | tee $(case a in case) :;; esac) /etc/zz"), ["/etc/zz"], "case) is a pattern, not a new case (review R1-002)");
		assert.deepEqual(targets("echo x | tee $((case a in a) :;; esac)) /etc/zz"), ["/etc/zz"], "a case in a subshell inside a substitution");
		assert.ok(targets("esac; tee $(x) /etc/zz").includes("/etc/zz"), "an esac with no case");
		assert.doesNotThrow(() => targets("tee $(case a in a) /etc/zz"));
	});

	it("the words after ) are a command of their own only when the substitution was the command name (verify B1 recheck, review R1-001)", () => {
		for (const command of ["$(true) tee <(true) /etc/zz", "nice $(true) tee $(true) /etc/zz", "$(true) cp $(echo x) /etc/zz", "$(true) tee a$(true) /etc/zz", "echo x | $(true) tee $(echo -a) /etc/zz"]) {
			assert.ok(targets(command).includes("/etc/zz"), command);
		}
		// tee's arguments `cd /tmp` run no cd: `touch a` still writes the project's a.
		assert.ok(targets("tee $(x) cd /tmp && touch a").includes("/proj/a"));
		assert.ok(!targets("tee $(x) cd /tmp && touch a").includes("/tmp/a"));
		// A substitution that is the command name may print nothing: `cd /tmp` then runs.
		assert.deepEqual(targets("$(true) cd /tmp && touch a"), ["/tmp/a"]);
		// A name with a literal part (`a$(x)`) is an unknown command: the words after ) are its arguments.
		assert.deepEqual(targets("a$(x) cd /tmp && touch a"), ["/proj/a"]);
		// One made only of expansions (`$x$(y)`) may print nothing, as `$(true)` may: the cd runs.
		assert.deepEqual(targets("$x$(y) cd /tmp && touch a"), ["/tmp/a"]);
		assert.ok(targets("$(x) $(y) tee /etc/zz").includes("/etc/zz"), "two substitutions as the name: tee is still read");
		assert.ok(targets("command nice $(true) tee /etc/zz").includes("/etc/zz"), "wrappers in a row");
	});

	it("a command name that only holds backticks, a quoted $(…), or variables: the words after it are still a command", () => {
		for (const command of ["`true` tee /etc/zz", "`echo a b` tee /etc/zz", "`echo $x` tee /etc/zz", "</dev/null `true` tee /etc/zz", "`true` </dev/null tee /etc/zz", '"$(true)" tee /etc/zz', '"`true`" tee /etc/zz', "nice `true` tee /etc/zz", 'echo x | "$(true)" tee -a /etc/zz', "`true``true` tee /etc/zz", '`true`"$(true)" tee /etc/zz', 'sudo "$(echo nice)" tee /etc/zz', "`true` tee <(true) /etc/zz", "`true`$(true) tee /etc/zz", "$SUDO tee /etc/zz", '"${SUDO}" tee /etc/zz', "$1 tee /etc/zz", "`true` `true` tee /etc/zz", "if true; then `true` tee /etc/zz; fi"]) {
			assert.ok(targets(command).includes("/etc/zz"), command);
		}
		// A literal part makes the name a command of its own: bash runs no tee.
		for (const command of ["'$(true)' tee /etc/zz", "\\`true\\` tee /etc/zz", "x`true` tee /etc/zz", '"$(true) " tee /etc/zz', '"" tee /etc/zz']) {
			assert.deepEqual(targets(command), [], command);
		}
		assert.deepEqual(targets("`true` cd /tmp && touch a"), ["/tmp/a"], "read as $(true) cd is");
		assert.deepEqual(targets("echo `tee /etc/zz`"), ["/etc/zz"], "what the backtick runs is still read");
		assert.deepEqual(targets("tee `true` /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("`echo a > /etc/zz` tee b").includes("/etc/zz"), true, "a redirection inside the backtick");
	});

	it("a backtick or comment does not hide the next line or a command inside the backtick (verify B1, B2)", () => {
		for (const command of ["true # `\ntee /etc/zz", "ls # see `foo\necho x | tee -a /etc/zz", "ls # `\necho x > /etc/zz", "# a ` b\ntee /etc/zz ` c", "# `x`\ntee /etc/zz", "echo `true; tee /etc/zz`", "echo `(tee /etc/zz)`"]) {
			assert.ok(targets(command).includes("/etc/zz"), JSON.stringify(command));
		}
	});

	it("a quoted case inside a substitution is a word, not a case: its ) still closes the substitution (review R1-001, round 3)", () => {
		assert.deepEqual(targets("echo x | tee $('case' a) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets('echo x | tee $("case" a in a) /etc/zz'), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee <(\\case a) /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo $('case' a); (cd /tmp; ls); touch a"), ["/proj/a"], "no case is left open for a later subshell");
	});

	it("<& duplicates a descriptor: the word after it is still a target (verify advisory)", () => {
		assert.deepEqual(targets("echo x | tee <&0 /etc/zz"), ["/etc/zz"]);
		assert.deepEqual(targets("echo x | tee 0<&- /etc/zz"), ["/etc/zz"]);
	});

	it("sed in place: -i, -i.bak, --in-place, clustered flags, BSD empty suffix", () => {
		assert.deepEqual(targets("sed -i 's/a/b/' src/a.ts src/b.ts"), ["/proj/src/a.ts", "/proj/src/b.ts"]);
		assert.deepEqual(targets("sed -i.bak 's/a/b/' src/a.ts"), ["/proj/src/a.ts"]);
		assert.deepEqual(targets("sed --in-place 's/a/b/' src/a.ts"), ["/proj/src/a.ts"]);
		assert.deepEqual(targets("sed --in-place=.bak 's/a/b/' src/a.ts"), ["/proj/src/a.ts"]);
		assert.deepEqual(targets("sed -ni 's/a/b/p' src/a.ts"), ["/proj/src/a.ts"]);
		assert.deepEqual(targets("sed -i '' 's/a/b/' src/a.ts"), ["/proj/src/a.ts"]);
		assert.deepEqual(targets("sed -i -e 's/a/b/' src/a.ts"), ["/proj/src/a.ts"]);
	});

	it("sed without in-place only reads", () => {
		assert.deepEqual(targets("sed 's/a/b/' src/a.ts"), []);
		assert.deepEqual(targets("sed -n -e 's/i/x/p' src/a.ts"), []);
		assert.deepEqual(targets("sed -n '/in/p' src/a.ts"), []);
	});

	it("cp, mv, install and ln use the destination", () => {
		assert.deepEqual(targets("cp a.txt b.txt"), ["/proj/b.txt"]);
		assert.deepEqual(targets("cp -r src dist"), ["/proj/dist"]);
		assert.deepEqual(targets("mv a.txt src/b.txt"), ["/proj/src/b.txt"]);
		assert.deepEqual(targets("install -m 755 tool bin/tool"), ["/proj/bin/tool"]);
		assert.deepEqual(targets("ln -s ../a.txt link.txt"), ["/proj/link.txt"]);
		assert.deepEqual(targets("cp a.txt b.txt dir/"), ["/proj/dir"]);
	});

	it("honors -t / --target-directory", () => {
		assert.deepEqual(targets("cp -t out a.txt b.txt"), ["/proj/out"]);
		assert.deepEqual(targets("mv --target-directory=out a.txt"), ["/proj/out"]);
		assert.deepEqual(targets("cp --target-directory out a.txt"), ["/proj/out"]);
	});

	it("touch, mkdir and truncate", () => {
		assert.deepEqual(targets("touch a.txt b.txt"), ["/proj/a.txt", "/proj/b.txt"]);
		assert.deepEqual(targets("mkdir -p src/new/deep"), ["/proj/src/new/deep"]);
		assert.deepEqual(targets("truncate -s 0 a.log b.log"), ["/proj/a.log", "/proj/b.log"]);
		assert.deepEqual(targets("truncate --size=0 a.log"), ["/proj/a.log"]);
	});

	it("looks through wrappers and shell -c scripts", () => {
		assert.deepEqual(targets("sudo tee a.txt"), ["/proj/a.txt"]);
		assert.deepEqual(targets("env FOO=1 cp a b"), ["/proj/b"]);
		assert.deepEqual(targets("bash -c 'echo x > a.txt'"), ["/proj/a.txt"]);
	});

	it("collects targets across separators", () => {
		assert.deepEqual(targets("touch a && echo x > b; cp c d"), ["/proj/a", "/proj/b", "/proj/d"]);
		assert.deepEqual(targets("if true; then echo x > a; fi"), ["/proj/a"]);
	});

	it("does not flag commands that only read", () => {
		assert.deepEqual(targets("npm test"), []);
		assert.deepEqual(targets("git status"), []);
		assert.deepEqual(targets("cat src/a.ts | grep foo"), []);
		assert.deepEqual(targets("ls -la"), []);
		assert.deepEqual(targets("cp"), []);
	});

	it("skips unresolvable arguments", () => {
		assert.deepEqual(targets('cp a "$DEST"'), []);
		assert.deepEqual(targets("touch src/*.ts"), []);
		assert.deepEqual(targets("tee $(pwd)/x"), []);
	});
});

describe("writesOutsideSurfaces", () => {
	const surfaces = ["src/a.ts", "tests"];
	const violations = (command: string, cwd: string = CWD) => writesOutsideSurfaces(command, cwd, CWD, surfaces);

	it("allows writes inside the surfaces", () => {
		assert.deepEqual(violations("echo x > src/a.ts"), []);
		assert.deepEqual(violations("sed -i 's/a/b/' tests/x.test.ts"), []);
		assert.deepEqual(violations("cd tests && touch new.test.ts"), []);
	});

	it("reports project paths outside the surfaces, relative to the root", () => {
		assert.deepEqual(violations("cat > src/b.ts <<'E'\nx\nE"), ["src/b.ts"]);
		assert.deepEqual(violations("cp tests/a.ts README.md"), ["README.md"]);
		assert.deepEqual(violations("touch a b", "/proj/src"), ["src/a", "src/b"]);
		assert.deepEqual(violations("echo x > ../sibling/file", "/proj/src"), ["sibling/file"]);
		assert.deepEqual(violations("echo x > ../../outside/file", "/proj/src"), []);
	});

	it("leaves targets outside the project root alone, including scratch dirs", () => {
		assert.deepEqual(violations("grep -rn x src > /tmp/out"), []);
		assert.deepEqual(violations("echo x > /tmp/scratch/a.txt && cp /tmp/a /tmp/b"), []);
		assert.deepEqual(violations("cd /elsewhere && touch a"), []);
	});

	it("does not report the project root itself", () => {
		assert.deepEqual(violations("mkdir -p ."), []);
	});

	it("skips unresolvable targets", () => {
		assert.deepEqual(violations('echo x > "$F"'), []);
	});
});

describe("bash write targets: working directory", () => {
	it("resolves against a literal cd prefix", () => {
		assert.deepEqual(targets("cd src && echo x > a.ts"), ["/proj/src/a.ts"]);
		assert.deepEqual(targets("cd /other && touch a"), ["/other/a"]);
		assert.deepEqual(targets("cd src; cd .. && touch a"), ["/proj/a"]);
	});

	it("uses the given cwd when there is no cd", () => {
		assert.deepEqual(targets("touch a", "/proj/sub"), ["/proj/sub/a"]);
	});

	it("drops relative targets after an unresolvable cd, keeps absolute ones", () => {
		assert.deepEqual(targets('cd "$DIR" && touch a /abs/b'), ["/abs/b"]);
		assert.deepEqual(targets("cd && touch a"), []);
	});
});

describe("bash write targets: shell syntax that is not a redirection", () => {
	it("ignores > inside arithmetic and [[ ]] comparisons", () => {
		assert.deepEqual(targets("if (( $# > 1 )); then echo many; fi"), []);
		assert.deepEqual(targets("n=3; (( n > 100 )) && echo long"), []);
		assert.deepEqual(targets("echo $(( 3 > 2 ))"), []);
		assert.deepEqual(targets("[[ a > b ]] && echo yes"), []);
	});
});

describe("bash write targets: cd scope", () => {
	it("does not carry a cd out of a subshell", () => {
		assert.deepEqual(targets("(cd src && npm test) > test.log 2>&1"), ["/proj/test.log"]);
		assert.deepEqual(targets("(cd src && touch a) && touch README.md"), ["/proj/src/a", "/proj/README.md"]);
	});

	it("does not carry a cd out of a sh -c script", () => {
		assert.deepEqual(targets("sh -c 'cd src && touch a'; touch README.md"), ["/proj/src/a", "/proj/README.md"]);
	});
});

describe("bash write targets: line continuations and quotes in a double-quoted ${…} (guard brace gaps)", () => {
	it("reads the command after a split or quoted ${…} as bash and sh do", () => {
		for (const command of ["$\\\n{X} tee /etc/zz", '"$\\\n{X}" tee /etc/zz', "${X\\\n} tee /etc/zz", "echo x | $\\\n{P} tee /etc/zz", 'echo "${U-\'"\'}"; tee /etc/zz', '"${U-\'"\'}" tee /etc/zz', 'echo "${U-\'}"; tee /etc/zz; echo "\'}"', 'echo "${U-\'"\'}$(touch /etc/zz)"']) {
			assert.ok(targets(command).includes("/etc/zz"), JSON.stringify(command));
		}
	});

	it("reads a ${…} name that holds a blank or quote as one dynamic word, as the classifier does", () => {
		for (const command of ['"${X:-a b}" tee /etc/zz', "${X:-a b} tee /etc/zz", "${X:+'}'} tee /etc/zz", "`true; true` tee /etc/zz", "cd /etc && ${X:-a b} tee zz"]) {
			assert.ok(targets(command).includes("/etc/zz"), command);
		}
		assert.deepEqual(targets("echo ${X:-a b} > /tmp/o"), ["/tmp/o"], "no target twice");
	});

	// Round 2 (verify B2): a comment that ends in a backslash still ends its line, so the substitution on the next one runs.
	it("reads a substitution on the line after a comment that ends in a backslash", () => {
		for (const command of ['true # \\\necho "$(tee /etc/zz)"', "true # \\\necho `tee /etc/zz`", "bash -c 'true # \\\ntee /etc/zz'"]) {
			assert.ok(targets(command).includes("/etc/zz"), JSON.stringify(command));
		}
	});
});

describe("bash write targets: conditionals and cd scope", () => {
	it("keeps a real redirect after an arithmetic or [[ ]] test", () => {
		assert.deepEqual(targets("(( x > 1 )) && echo y > README.md"), ["/proj/README.md"]);
		assert.deepEqual(targets("[[ a > b ]] && echo y > README.md"), ["/proj/README.md"]);
	});

	it("still finds writes in command substitutions inside conditionals", () => {
		assert.deepEqual(targets("[[ -n $(echo x > README.md) ]]"), ["/proj/README.md"]);
		assert.deepEqual(targets("echo $(( $(touch README.md) + 1 ))"), ["/proj/README.md"]);
	});

	it("does not treat a case pattern ) as the end of a subshell", () => {
		assert.deepEqual(targets("(cd other; case x in a) ;; esac; touch ../README.md)"), ["/proj/README.md"]);
		assert.deepEqual(targets("(cd src; case x in a) touch b;; esac; touch c)"), ["/proj/src/b", "/proj/src/c"]);
	});
});

describe("bash write targets: case patterns and substitutions in conditionals", () => {
	it("keeps subshell cd scope across (a) patterns, multiple arms and newlines", () => {
		assert.deepEqual(targets("(cd src; case x in (a) touch b;; (b|c) touch d;; esac; touch c); touch e"), ["/proj/src/b", "/proj/src/d", "/proj/src/c", "/proj/e"]);
		assert.deepEqual(targets("(cd src; case x in a) touch b;; b) touch c;; *) touch d;; esac; touch e); touch f"), ["/proj/src/b", "/proj/src/c", "/proj/src/d", "/proj/src/e", "/proj/f"]);
		assert.deepEqual(targets("(cd src\ncase x in\na) touch b;;\nesac\ntouch c\n); touch d"), ["/proj/src/b", "/proj/src/c", "/proj/d"]);
	});

	it("closes the subshell right after esac", () => {
		assert.deepEqual(targets("(cd src; case x in a) touch b;; esac); touch README.md"), ["/proj/src/b", "/proj/README.md"]);
		assert.deepEqual(targets("(cd src; case x in a) touch b;; esac > ../README.md); touch d"), ["/proj/src/b", "/proj/README.md", "/proj/d"]);
	});

	it("tracks a case nested in a subshell inside a case arm", () => {
		assert.deepEqual(
			targets("(cd other; case x in a) (cd ../src; case y in b) touch q;; esac; touch r); touch s;; esac; touch t); touch u"),
			["/proj/src/q", "/proj/src/r", "/proj/other/s", "/proj/other/t", "/proj/u"],
		);
		assert.deepEqual(targets("(cd src; case x in a) case y in b) touch q;; esac; touch r;; esac; touch s); touch t"), ["/proj/src/q", "/proj/src/r", "/proj/src/s", "/proj/t"]);
	});

	it("treats case and esac as plain words when they are arguments", () => {
		assert.deepEqual(targets("echo esac > README.md"), ["/proj/README.md"]);
		assert.deepEqual(targets("(cd src; case x in a) echo esac;; esac; touch c); touch d"), ["/proj/src/c", "/proj/d"]);
		assert.deepEqual(targets("(cd src; echo case; touch c); touch d"), ["/proj/src/c", "/proj/d"]);
	});

	it("handles a case statement inside a command substitution", () => {
		assert.deepEqual(targets("(cd src; echo $(case x in a) echo;; esac); touch c); touch d"), ["/proj/src/c", "/proj/d"]);
		assert.deepEqual(targets("cd src; x=$(case y in a) cd ..;; esac); touch c"), ["/proj/src/c"]);
	});

	it("finds writes in substitutions inside conditionals, but not in quoted or escaped text", () => {
		assert.deepEqual(targets("[[ $(echo ']]') ]] > README.md"), ["/proj/README.md"]);
		assert.deepEqual(targets("[[ \"$(touch README.md)\" ]]"), ["/proj/README.md"]);
		assert.deepEqual(targets("[[ $(echo a > b) > c ]]"), ["/proj/b"]);
		assert.deepEqual(targets("[[ $(cd other; touch q) ]]; touch r"), ["/proj/other/q", "/proj/r"]);
		assert.deepEqual(targets("[[ $(echo $(touch README.md)) ]]"), ["/proj/README.md"]);
		assert.deepEqual(targets("[[ '$(touch README.md)' ]]"), []);
		assert.deepEqual(targets("[[ \\$(touch README.md) ]]"), []);
		assert.deepEqual(targets("[[ $(echo ']] > other/q') ]]"), []);
	});
});
