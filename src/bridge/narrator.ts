/**
 * Spoken-progress helpers for delegated coding turns: a throttle that gates how
 * often the host narrates, and a tool→phrase describer. Both pure/testable.
 */

/**
 * Gates spoken progress notes: none until the turn has run `minTurnMs`, then at
 * most one per `cadenceMs`. Stateful across a single delegated turn; `reset()`
 * per new turn.
 */
export class ProgressThrottle {
	#minTurnMs: number;
	#cadenceMs: number;
	#lastAt: number | null = null;

	constructor(minTurnMs: number, cadenceMs: number) {
		this.#minTurnMs = minTurnMs;
		this.#cadenceMs = cadenceMs;
	}

	/** Should a progress note be spoken now, given the turn's start time? Records emission. */
	shouldEmit(nowMs: number, turnStartMs: number): boolean {
		if (nowMs - turnStartMs < this.#minTurnMs) return false;
		if (this.#lastAt !== null && nowMs - this.#lastAt < this.#cadenceMs) return false;
		this.#lastAt = nowMs;
		return true;
	}

	reset(): void {
		this.#lastAt = null;
	}
}

const VERBS: Record<string, string> = {
	read: "Reading",
	write: "Writing",
	edit: "Editing",
	ast_edit: "Editing",
	bash: "Running a command",
	eval: "Running code",
	search: "Searching",
	grep: "Searching",
	find: "Looking for files",
	glob: "Looking for files",
	lsp: "Checking the code",
	debug: "Debugging",
	task: "Running subagents",
	web_search: "Searching the web",
	github: "Checking GitHub",
};

function basename(p: string): string {
	const parts = p.split(/[\\/]/);
	return parts[parts.length - 1] || p;
}

/** A short, spoken-friendly phrase for a running tool, e.g. "Reading auth.ts". */
export function describeTool(toolName: string, args: unknown, intent?: string): string {
	if (intent && intent.trim()) return intent.trim();
	const verb = VERBS[toolName];
	let target = "";
	if (args !== null && typeof args === "object" && "path" in args) {
		const p: unknown = args.path;
		if (typeof p === "string") target = basename(p);
	}
	if (verb && target) return `${verb} ${target}`;
	if (verb) return verb;
	return `Running ${toolName}`;
}
