// The brigadev bus: typed `brigadev:*` channels on Pi's shared event bus (`pi.events`), the one contract between
// the harness extensions that produce workflow state and what shows it (the pi-agent-dashboard adapter, the T3 add-on).
// Every payload is a full, idempotent snapshot of one keyed thing, so a consumer that drops or reorders a frame only
// ever shows a stale value, never a corrupt one. The bus is outbound only: nothing on it changes what the harness does.

/** The subset of Pi's `EventBus` the harness uses. */
export interface Bus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

export const BUS = {
	/** Inferred loop phase. latest, key `scope`. */
	phase: "brigadev:phase",
	/** The todo list. latest, key `scope`. */
	todo: "brigadev:todo",
	/** One finished `check` run. live. */
	check: "brigadev:check",
	/** One subagent task. stream, key `id`. */
	agent: "brigadev:agent",
	/** One guard decision on a tool call. live. */
	guard: "brigadev:guard",
	/** The guard's permission mode. latest, key `scope`. */
	mode: "brigadev:mode",
} as const;
export type Channel = (typeof BUS)[keyof typeof BUS];

export type Delivery = "live" | "latest" | "stream";
export interface ChannelSpec {
	/** Event type a consumer sees: `[a-z0-9_]` (the dashboard's rule). */
	as: string;
	delivery: Delivery;
	/** Payload field that identifies the snapshot; required for latest and stream. */
	key?: string;
	/** One snapshot per session (phase, todo, mode): a consumer that bounds its memory never evicts it. */
	singleton?: boolean;
}

/** The channels and how a consumer should keep them. */
export const CHANNELS: Record<Channel, ChannelSpec> = {
	[BUS.phase]: { as: "brigadev_phase", delivery: "latest", key: "scope", singleton: true },
	[BUS.todo]: { as: "brigadev_todo", delivery: "latest", key: "scope", singleton: true },
	[BUS.check]: { as: "brigadev_check", delivery: "live" },
	[BUS.agent]: { as: "brigadev_agent", delivery: "stream", key: "id" },
	[BUS.guard]: { as: "brigadev_guard", delivery: "live" },
	[BUS.mode]: { as: "brigadev_mode", delivery: "latest", key: "scope", singleton: true },
};

/** The steps of the loop in `assets/orchestrator.md`, plus `idle` between runs. */
export const PHASES = ["authorize", "explore", "decide", "implement", "check", "commit", "close"] as const;
export type Phase = (typeof PHASES)[number] | "idle";

export interface PhaseState {
	scope: "loop";
	phase: Phase;
	/** When this phase began (ms). */
	since: number;
	/** Phases seen in the current agent run, in order of first appearance. */
	visited: Phase[];
	running: boolean;
	/** The phase is guessed from tool activity, not declared by the model. */
	source: "inferred";
	/** What moved it there, e.g. `edit lib/bus.ts`. */
	detail?: string;
}

export interface TodoItem {
	id: string;
	text: string;
	status: string;
	note?: string;
}
export interface TodoState {
	scope: "todo";
	todos: TodoItem[];
}

export interface CheckState {
	/** The tool call id. */
	id: string;
	command: string;
	outcome: string;
	exitCode?: number;
	counts?: { pass?: number; fail?: number; skipped?: number };
	durationMs?: number;
	at: number;
}

export type AgentStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export interface AgentState {
	/** `<launchId>:<index>`, stable for the task's life. */
	id: string;
	launchId: string;
	index: number;
	agent: string;
	/** First line of the task. */
	task: string;
	/** The whole task, capped. */
	taskText?: string;
	/** The launch's reason (delegation trigger or `Risk: ...`). */
	reason?: string;
	/** The child's most recent tool calls, oldest first. */
	steps?: AgentStep[];
	/** What the parent is told, once settled (capped). */
	output?: string;
	status: AgentStatus;
	model?: string;
	thinking?: string;
	tokens: number;
	cost: number;
	/** Latest assistant text, trimmed to its tail. */
	partial?: string;
	runId?: string;
	startedAt?: number;
	endedAt?: number;
}

export interface AgentStep {
	tool: string;
	/** Path, command or pattern of the call, capped. */
	summary: string;
}

export interface GuardDecision {
	id: string;
	toolCallId?: string;
	tool?: string;
	/** The command or path judged. */
	subject?: string;
	action: "allow" | "confirm" | "block";
	reason?: string;
	at: number;
}

export interface ModeState {
	scope: "mode";
	mode: string;
}

/** Publishes one snapshot; a failing listener never breaks the producer. */
export function publish(bus: Bus | undefined, channel: Channel, data: unknown): void {
	if (!bus) return;
	try {
		bus.emit(channel, data);
	} catch {
		// A consumer is an observer: its failure must not change what the harness does.
	}
}

/** The tail of `text`, at most `max` characters, for live previews. */
export function tail(text: string | undefined, max = 600): string | undefined {
	if (!text) return undefined;
	return text.length <= max ? text : `…${text.slice(-max)}`;
}

/** A minimal in-memory `Bus`, for tests and for a session without `pi.events`. */
export function createBus(): Bus {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel, data) {
			for (const h of [...(handlers.get(channel) ?? [])]) h(data);
		},
		on(channel, handler) {
			const set = handlers.get(channel) ?? new Set();
			set.add(handler);
			handlers.set(channel, set);
			return () => void set.delete(handler);
		},
	};
}
