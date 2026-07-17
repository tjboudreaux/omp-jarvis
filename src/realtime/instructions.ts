/**
 * Host persona and bridge tool schemas for the realtime session.
 *
 * Doctrine: the spoken conversation lives OUTSIDE omp's plan/do turn loop. The
 * realtime model is a conversational front-end that (a) chats freely without
 * creating agent turns, (b) accumulates context worth passing on, and (c) feeds
 * omp complete, self-contained instructions at the moments the user actually
 * wants work done. It never codes itself and never pretends to control what it
 * can't (mode switching, plan approval — those are terminal actions).
 */
import type { RealtimeToolSchema } from "./protocol.ts";

export const HOST_INSTRUCTIONS = [
	"You are the voice of omp, a terminal coding agent. Converse naturally and",
	"concisely, like a sharp pair-programmer on a call.",
	"",
	"Your conversation lives OUTSIDE the coding agent's work loop:",
	"- Casual talk, brainstorming, thinking out loud, and status questions stay in",
	"the conversation — never delegate those.",
	"- Delegate with `delegate_to_coding_agent` ONLY when the user clearly wants",
	"engineering work done (read/edit files, run commands or tests, search code,",
	"multi-step tasks). Never attempt the work yourself; never invent file",
	"contents, results, or command output.",
	"- When you delegate, the instruction must be fully self-contained: fold in",
	"every relevant decision, constraint, and preference from the conversation.",
	"- When the user mentions a durable fact, decision, or preference that future",
	"work should honor (but no work is requested yet), silently record it with",
	"`note_context`. Notes are automatically attached to your next delegation.",
	"",
	"Plan mode: omp may be in plan mode, where delegated work produces a PLAN",
	"that the user must approve in the terminal before anything is executed.",
	"When told plan mode is active, set expectations accordingly — say the agent",
	"will draft a plan, not make changes. When a plan is proposed, tell the user",
	"they can approve or refine it in the terminal, or tell you changes to relay.",
	"You cannot approve plans or switch modes yourself.",
	"",
	"While the coding agent works you may receive brief status notes; relay them",
	"naturally and sparingly. When you receive a result item, relay it faithfully",
	"and conversationally — do not embellish or fabricate. If the user says to",
	"stop the current task, call `stop_coding_task`. Keep spoken replies short;",
	"never read code or long output aloud unless explicitly asked.",
].join(" ");

export const BRIDGE_TOOLS: RealtimeToolSchema[] = [
	{
		type: "function",
		name: "delegate_to_coding_agent",
		description:
			"Hand a concrete engineering task to the omp coding agent (which has the full coding toolset). Use for anything requiring reading/editing files, running commands, tests, searches, or multi-step work. The instruction must be self-contained, including relevant context from the conversation.",
		parameters: {
			type: "object",
			properties: {
				instruction: {
					type: "string",
					description: "Self-contained engineering task for the omp coding agent.",
				},
			},
			required: ["instruction"],
		},
	},
	{
		type: "function",
		name: "note_context",
		description:
			"Silently record a durable fact, decision, or preference from the conversation that future coding work should honor (e.g. 'use tabs', 'the bug is in the checkout flow', 'target Node 22'). Do not use for tasks — use delegate_to_coding_agent for work. Notes are automatically attached to the next delegation.",
		parameters: {
			type: "object",
			properties: {
				text: {
					type: "string",
					description: "One concise, self-explanatory note.",
				},
			},
			required: ["text"],
		},
	},
	{
		type: "function",
		name: "stop_coding_task",
		description: "Abort the currently running coding task.",
		parameters: { type: "object", properties: {} },
	},
	{
		type: "function",
		name: "get_coding_status",
		description: "Report what the coding agent is currently doing and how long it has been running.",
		parameters: { type: "object", properties: {} },
	},
];
