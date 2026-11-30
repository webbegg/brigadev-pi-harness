// Pi's select for test contexts that answer permission questions with a `confirm` stub. An RPC client (T3 Code) gets the guard's
// permission questions as a select (Yes / ... / Show details / No): this answers it the way the test's confirm answers, with the
// title's first line as the title and the rest as the body, so a test keeps recording and answering one dialog per question
// ("Show details" asks again with the details: a second dialog).
//
// The confirm stub answers `true`/`false` (Yes/No), or the label of one of the offered options: the session yes
// (SESSION_LABEL) or "Show details" (DETAILS_LABEL). A label that was not offered fails the test: the question did not offer it.

type Confirm = (title: string, body: string, opts?: { signal?: AbortSignal }) => Promise<boolean | string> | boolean | string;

export function selectVia(confirm: Confirm, other: (title: string, options: string[]) => Promise<string | undefined> = async () => undefined) {
	return async (text: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> => {
		if (!options.includes("Yes") || !options.includes("No")) return other(text, options);
		const cut = text.indexOf("\n");
		const answer = await confirm(cut < 0 ? text : text.slice(0, cut), cut < 0 ? "" : text.slice(cut + 1), opts);
		if (typeof answer === "boolean") return answer ? "Yes" : "No";
		if (!options.includes(answer)) throw new Error(`rpc-select: "${answer}" was not offered (options: ${options.join(" / ")})`);
		return answer;
	};
}
