// A human prompt in Pi's dialogs: the guard's permission question and ask_user_choice's choice. The run's abort signal
// closes an open dialog and counts as no answer, so a late answer cannot resume a call the user aborted.

/** The part of Pi's `ctx` that `askPermission` uses (`select`: for its third answer and "Show details"). */
export interface ConfirmHost {
	ui: {
		confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
		select?(title: string, options: string[], opts?: { signal?: AbortSignal; blockedKind?: "permission" | "question" | "auth" }): Promise<string | undefined>;
	};
}

/** A permission question: `details` is text a dialog may fold away; `sessionLabel` offers a third answer, yes for the rest of the session. */
export interface PermissionSpec {
	title: string;
	body: string;
	details?: string;
	sessionLabel?: string;
}

export type PermissionAnswer = "yes" | "session" | "no";

/** Shows the TUI side in place of Pi's dialogs (the guard's card); resolves the answer, or null when dismissed. */
export type ShowPermission = (signal: AbortSignal) => Promise<PermissionAnswer | null>;

/** An answer to a choice: one option's label, or the user's own text. */
export interface ChoiceAnswer {
	answer: string;
	wasCustom: boolean;
}

/** The RPC select's answer that shows a permission's details (the card's `d`). */
export const DETAILS_LABEL = "Show details";

/**
 * Runs `ask` with a signal of its own that aborts with `signal`. Resolves null when `signal` aborts (before the dialog opens,
 * while it is open, or before its answer is taken): the dialog is closed and whatever it reports afterwards is ignored.
 */
function untilAborted<T>(signal: AbortSignal | undefined, ask: (signal: AbortSignal) => Promise<T | null>): Promise<T | null> {
	if (signal?.aborted) return Promise.resolve(null);
	const controller = new AbortController();
	return new Promise<T | null>((resolve, reject) => {
		const onAbort = () => {
			controller.abort();
			resolve(null);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		const done = () => signal?.removeEventListener("abort", onAbort);
		let pending: Promise<T | null>;
		try {
			pending = ask(controller.signal);
		} catch (error) {
			done();
			reject(error);
			return;
		}
		pending.then(
			(value) => {
				done();
				resolve(signal?.aborted ? null : value);
			},
			(error) => {
				done();
				if (signal?.aborted) resolve(null);
				else reject(error);
			},
		);
	});
}

/**
 * A permission question, with folded `details` and an optional third answer (`sessionLabel`: yes, and do not ask again this
 * session). `show` replaces Pi's dialogs (the guard's card); without it (an RPC client: T3 Code), Pi's select asks with the short
 * text and offers "Show details", which asks again with the details, as the card does; with neither details nor a third answer it
 * asks with confirm. Dismissed, aborted (`signal`, the run's), or no answer: "no".
 */
export async function askPermission(ctx: ConfirmHost, spec: PermissionSpec, signal?: AbortSignal, show?: ShowPermission): Promise<PermissionAnswer> {
	const { title, body, details, sessionLabel } = spec;
	const ask = async (dialogSignal: AbortSignal): Promise<PermissionAnswer | null> => {
		if (show) return show(dialogSignal);
		if ((sessionLabel || details) && typeof ctx.ui.select === "function") {
			for (let open = false; ; open = true) {
				const options = ["Yes", ...(sessionLabel ? [sessionLabel] : []), ...(details && !open ? [DETAILS_LABEL] : []), "No"];
				const text = open ? `${title}\n${body}\n\n${details}` : `${title}\n${body}`;
				const picked = await ctx.ui.select(text, options, { signal: dialogSignal, blockedKind: "permission" });
				// Only where it was offered (a client may send any string); anything else that is not an answer is a no.
				if (picked === DETAILS_LABEL && details && !open && !dialogSignal.aborted) continue;
				return picked === undefined ? null : picked === "Yes" ? "yes" : picked === sessionLabel ? "session" : "no";
			}
		}
		return (await ctx.ui.confirm(title, body, { signal: dialogSignal })) ? "yes" : "no";
	};
	return (await untilAborted(signal, ask)) ?? "no";
}

/**
 * A question with options. `runTui` shows the component and resolves with its answer (null when dismissed); it hands over the
 * function that closes the component, which is called when `signal` (the run's) aborts, which resolves null.
 */
export function askChoice(runTui: (onClose: (close: () => void) => void) => Promise<ChoiceAnswer | null>, signal?: AbortSignal): Promise<ChoiceAnswer | null> {
	return untilAborted(signal, (dialogSignal) =>
		runTui((close) => {
			const closeQuietly = () => {
				try {
					close();
				} catch {
					// A component that cannot be closed is left to its own end; its result is ignored.
				}
			};
			if (dialogSignal.aborted) closeQuietly();
			else dialogSignal.addEventListener("abort", closeQuietly, { once: true });
		}),
	);
}
