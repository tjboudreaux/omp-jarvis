/**
 * Delegation bridge: routes the realtime host's tool calls to omp's coding
 * agent, narrates progress, and relays the final result. The realtime model is
 * the conversational supervisor; omp does the real engineering.
 *
 * The spoken conversation lives OUTSIDE omp's plan/do loop:
 * - `note_context` accumulates conversation facts; they are prepended to the
 *   next delegation so instructions arrive self-contained.
 * - Re-entrant delegation while a turn runs is a steer amendment.
 * - Plan mode: a `write` to `xd://propose` is the definitive "plan is awaiting
 *   approval" signal — announced immediately, and the final relay reminds the
 *   user the approve/refine review lives in the terminal (extensions cannot
 *   approve plans or switch modes; the voice never pretends to).
 * - Blocking states (ask tool, tool-approval requests) are spoken immediately,
 *   bypassing the progress throttle — silence is the one thing a voice UI
 *   must never leave unexplained.
 */
import { describeTool, ProgressThrottle } from "./narrator.ts";
import { matchesStopWord } from "./stopwords.ts";

/** Realtime client subset the bridge needs (DI seam for tests). */
export interface BridgeClient {
	sendFunctionCallOutput(callId: string, output: string): void;
	createResponse(instructions?: string): void;
	sendSystemText(text: string): void;
}

export interface BridgeDeps {
	client: BridgeClient;
	/** Drive omp's coding agent (pi.sendUserMessage). */
	sendUserMessage(text: string, options?: { deliverAs?: "steer" | "followUp" }): void;
	/** Abort the in-flight omp turn (ctx.abort). */
	abortAgent(): void;
	/** Whether omp is currently in plan mode (read from the system prompt). */
	isPlanMode(): boolean;
	stopWords: string[];
	minTurnMs: number;
	cadenceMs: number;
	/** Early-relay threshold in chars (0 disables incremental relay). */
	earlyRelayChars: number;
	now?: () => number;
	/** Notify the controller/widget of delegation start/stop and current task. */
	onDelegatingChange?(active: boolean, task?: string): void;
	/** Notify the controller/widget of the current tool phrase during a turn. */
	onToolStatus?(phrase: string): void;
}

export class DelegationBridge {
	#d: BridgeDeps;
	#now: () => number;
	#throttle: ProgressThrottle;
	#delegating = false;
	#task: string | undefined;
	#turnStartMs = 0;
	#finalText = "";
	/** High-water mark into #finalText: everything before it was already relayed. */
	#relayedUpTo = 0;
	#notes: string[] = [];
	#planPending = false;
	/** Propose write in flight; announced only when the write SUCCEEDS. */
	#pendingPropose: { id: string | undefined; title: string } | undefined;

	constructor(deps: BridgeDeps) {
		this.#d = deps;
		this.#now = deps.now ?? (() => Date.now());
		this.#throttle = new ProgressThrottle(deps.minTurnMs, deps.cadenceMs);
	}

	isDelegating(): boolean {
		return this.#delegating;
	}

	/** Conversation notes not yet attached to a delegation (view/test surface). */
	pendingNotes(): readonly string[] {
		return this.#notes;
	}

	/** Route a realtime function call. Returns true if it was a bridge tool. */
	handleFunctionCall(name: string, args: Record<string, unknown>, callId: string): boolean {
		if (name === "delegate_to_coding_agent") {
			const instruction = typeof args.instruction === "string" ? args.instruction : "";
			this.#delegate(instruction, callId);
			return true;
		}
		if (name === "note_context") {
			// Silent by design: no createResponse, so noting never interrupts the
			// conversation with spoken acknowledgements.
			if (typeof args.text === "string" && args.text.trim()) this.#notes.push(args.text.trim());
			this.#d.client.sendFunctionCallOutput(callId, "Noted.");
			return true;
		}
		if (name === "stop_coding_task") {
			this.stop(callId);
			return true;
		}
		if (name === "get_coding_status") {
			this.#d.client.sendFunctionCallOutput(callId, this.#statusText());
			this.#d.client.createResponse();
			return true;
		}
		return false;
	}

	/** Fold accumulated conversation notes into the outgoing instruction. */
	#composeInstruction(instruction: string): string {
		if (this.#notes.length === 0) return instruction;
		const notes = this.#notes.map((n) => `- ${n}`).join("\n");
		this.#notes = [];
		return `Context from the voice conversation:\n${notes}\n\nTask: ${instruction}`;
	}

	#delegate(instruction: string, callId: string): void {
		if (this.#delegating) {
			// Amendment to the running task: steer, acknowledge via the tool output,
			// keep the original turn correlation (no new delegating/turn state).
			if (instruction) this.#d.sendUserMessage(this.#composeInstruction(instruction), { deliverAs: "steer" });
			this.#d.client.sendFunctionCallOutput(callId, "Updated the current task.");
			return;
		}
		this.#delegating = true;
		this.#task = instruction;
		this.#finalText = "";
		this.#relayedUpTo = 0;
		this.#planPending = false;
		this.#pendingPropose = undefined;
		this.#throttle.reset();
		this.#turnStartMs = this.#now();
		this.#d.onDelegatingChange?.(true, instruction);
		this.#d.client.sendFunctionCallOutput(callId, "Delegated. Working now.");
		this.#d.client.createResponse(
			this.#d.isPlanMode()
				? "Acknowledge briefly. Plan mode is active: tell the user the agent will draft a plan for approval rather than making changes."
				: "Acknowledge briefly that you're starting.",
		);
		this.#d.sendUserMessage(this.#composeInstruction(instruction));
	}

	/** Reset the turn clock when omp's delegated turn actually begins. */
	markTurnStart(): void {
		if (this.#delegating) this.#turnStartMs = this.#now();
	}

	/** Reset per-message relay state: only the LAST assistant message is the result. */
	onAssistantMessageStart(): void {
		if (!this.#delegating) return;
		this.#finalText = "";
		this.#relayedUpTo = 0;
	}

	onAssistantDelta(delta: string): void {
		if (!this.#delegating) return;
		this.#finalText += delta;
		this.#maybeEarlyRelay();
	}

	/**
	 * Incremental relay: without this, the final answer's text streams to the
	 * screen for its whole duration while the bridge only ACCUMULATES it — no
	 * speech is requested until agent_end, so the user watches the entire answer
	 * render before audio generation even begins. Instead, once the unspoken
	 * tail crosses `earlyRelayChars` and ends a sentence, relay it now; the
	 * high-water mark dedupes, and agent_end relays only the remainder. The
	 * client's response queue coalesces the response.creates while every chunk
	 * item still reaches the conversation, so chunks are spoken in order.
	 */
	#maybeEarlyRelay(): void {
		const min = this.#d.earlyRelayChars;
		if (min <= 0) return;
		const unspoken = this.#finalText.slice(this.#relayedUpTo);
		if (unspoken.length < min) return;
		let cut = -1;
		const boundary = /[.!?…](?=\s|$)/g;
		for (const m of unspoken.matchAll(boundary)) cut = m.index + 1;
		if (cut <= 0) return; // no complete sentence yet — wait for more
		const chunk = unspoken.slice(0, cut).trim();
		this.#relayedUpTo += cut;
		this.#d.client.sendSystemText(`Partial result to relay now (more coming): ${chunk}`);
		this.#d.client.createResponse(
			"Relay this partial result to the user now, naturally — more is coming, do not conclude.",
		);
	}

	/** A tool started in the delegated turn: update status + maybe speak progress. */
	onToolStart(toolName: string, args: unknown, intent?: string, toolCallId?: string): void {
		if (!this.#delegating) return;
		// Plan proposal: a write to xd://propose. Core VALIDATES the title/plan
		// artifact and can reject it, so "review is open" is only true once the
		// write SUCCEEDS — record the pending propose here, announce in onToolEnd.
		const path = args !== null && typeof args === "object" && "path" in args ? args.path : undefined;
		if (toolName === "write" && typeof path === "string" && path.startsWith("xd://propose")) {
			const content = args !== null && typeof args === "object" && "content" in args ? args.content : undefined;
			const title = typeof content === "string" && content.trim() ? content.trim() : "a plan";
			this.#pendingPropose = { id: toolCallId, title };
			this.#d.onToolStatus?.(`submitting plan: ${title}`);
			return;
		}
		// The ask tool BLOCKS the whole turn on terminal input — spoken immediately
		// (bypassing the throttle), or the user sits in an unexplained silence.
		if (toolName === "ask") {
			this.#d.onToolStatus?.("waiting for your input");
			this.#d.client.sendSystemText(
				"The coding agent is asking a question in the terminal and is blocked waiting for the user's input.",
			);
			this.#d.client.createResponse("Tell the user the agent needs their input in the terminal.");
			return;
		}
		const phrase = describeTool(toolName, args, intent);
		this.#d.onToolStatus?.(phrase);
		if (this.#throttle.shouldEmit(this.#now(), this.#turnStartMs)) {
			this.#d.client.sendSystemText(`Progress: ${phrase}`);
			this.#d.client.createResponse("Give a one-line spoken status.");
		}
	}

	/** Tool finished in the delegated turn. Resolves a pending plan proposal. */
	onToolEnd(toolCallId: string | undefined, isError: boolean): void {
		const pending = this.#pendingPropose;
		if (!this.#delegating || !pending) return;
		if (pending.id !== undefined && toolCallId !== undefined && pending.id !== toolCallId) return;
		this.#pendingPropose = undefined;
		if (isError) {
			// Core rejected the proposal (bad title/missing artifact). The agent gets
			// the error and will retry — no review exists, so say nothing aloud.
			this.#d.onToolStatus?.("plan submission failed (agent retrying)");
			return;
		}
		this.#planPending = true;
		this.#d.onToolStatus?.(`plan ready: ${pending.title}`);
		this.#d.client.sendSystemText(
			`The coding agent proposed a plan titled "${pending.title}". The approve/refine review is open in the terminal.`,
		);
		this.#d.client.createResponse(
			"Tell the user the plan is ready: approve or refine it in the terminal, or tell you what to change.",
		);
	}

	/** Core requested approval to run a tool — the turn is blocked on the terminal. */
	onApprovalRequested(toolName: string, reason?: string): void {
		if (!this.#delegating) return;
		this.#d.onToolStatus?.(`approval needed: ${toolName}`);
		this.#d.client.sendSystemText(
			`The coding agent needs the user's approval in the terminal to run ${toolName}${reason ? ` (${reason})` : ""}.`,
		);
		this.#d.client.createResponse("Briefly tell the user their approval is needed in the terminal.");
	}

	/** omp's delegated turn finished: relay the unspoken remainder faithfully. */
	onAgentEnd(): void {
		if (!this.#delegating) return;
		const remainder = this.#finalText.slice(this.#relayedUpTo).trim();
		const spokeSome = this.#relayedUpTo > 0;
		const planPending = this.#planPending;
		this.#delegating = false;
		this.#task = undefined;
		this.#d.onDelegatingChange?.(false);
		const planInstruction =
			"Summarize the proposed plan in a sentence or two and remind the user to approve or refine it in the terminal — or tell you what to change.";
		if (remainder) {
			this.#d.client.sendSystemText(
				spokeSome ? `Remaining result to relay faithfully: ${remainder}` : `Result to relay faithfully: ${remainder}`,
			);
			this.#d.client.createResponse(
				planPending
					? planInstruction
					: spokeSome
						? "Relay this remaining result and wrap up briefly."
						: "Relay this result to the user faithfully and conversationally.",
			);
		} else if (spokeSome) {
			this.#d.client.sendSystemText("The coding task finished; the result was already relayed.");
			this.#d.client.createResponse(planPending ? planInstruction : "Wrap up in one short sentence.");
		} else {
			this.#d.client.sendSystemText("The coding task finished with no message.");
			this.#d.client.createResponse("Let the user know the task is done.");
		}
	}

	/** Spoken stop-word fast path (final transcripts only). */
	onUserTranscript(text: string, final: boolean): void {
		if (final && this.#delegating && matchesStopWord(text, this.#d.stopWords)) this.stop();
	}

	/** Abort the running omp turn (tool call or stop-word). */
	stop(callId?: string): void {
		if (!this.#delegating) {
			if (callId) {
				this.#d.client.sendFunctionCallOutput(callId, "No coding task is running.");
				this.#d.client.createResponse();
			}
			return;
		}
		this.#delegating = false;
		this.#task = undefined;
		this.#d.onDelegatingChange?.(false);
		this.#d.abortAgent();
		if (callId) this.#d.client.sendFunctionCallOutput(callId, "Stopped the current task.");
		this.#d.client.sendSystemText("The coding task was stopped.");
		this.#d.client.createResponse("Confirm the task was stopped.");
	}

	#statusText(): string {
		return this.#delegating ? `Working on: ${this.#task ?? "a task"}` : "Idle — no coding task running.";
	}
}
