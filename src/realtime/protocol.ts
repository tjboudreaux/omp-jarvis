/**
 * OpenAI Realtime WebSocket protocol (GA shape) — the server-event subset this
 * extension consumes and the client-frame builders it sends. Builders are pure
 * and exported as the unit-test seam for wire correctness.
 *
 * GA specifics (vs the older beta):
 * - Session config is nested under `session.audio.input/output` with
 *   `output_modalities`, not flat `input_audio_format`/`output_audio_format`.
 * - Audio streams as `response.output_audio.delta/done` (beta: `response.audio.*`);
 *   transcript as `response.output_audio_transcript.delta` (beta:
 *   `response.audio_transcript.delta`). We match BOTH name sets for resilience.
 * - Audio is base64 s16le mono @ 24 kHz (`audio/pcm`, rate 24000) both ways.
 */

export interface RealtimeToolSchema {
	type: "function";
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

/** GA server VAD block (lives under session.audio.input.turn_detection). */
export interface RealtimeVad {
	type: "server_vad";
	threshold: number;
	prefix_padding_ms: number;
	silence_duration_ms: number;
	/** Auto-generate a response when the user's turn ends (hands-free). */
	create_response: true;
	/**
	 * Server-side auto-interrupt. We keep this false and do barge-in ourselves
	 * (flush + cancel + client-accurate truncate) because the server cannot know
	 * how much buffered audio the user actually heard.
	 */
	interrupt_response: false;
}

export interface SessionConfig {
	model: string;
	voice: string;
	instructions: string;
	/** Input transcription model (e.g. "whisper-1", "gpt-4o-mini-transcribe"). */
	transcriptionModel: string;
	/** server_vad in "vad" mode; null disables auto-turn detection for PTT. */
	turnDetection: RealtimeVad | null;
	tools: RealtimeToolSchema[];
}

// ── Server event type-name sets (GA primary + beta fallback) ─────────────────

export const AUDIO_DELTA_TYPES = ["response.output_audio.delta", "response.audio.delta"] as const;
export const AUDIO_DONE_TYPES = ["response.output_audio.done", "response.audio.done"] as const;
export const ASSISTANT_TRANSCRIPT_DELTA_TYPES = [
	"response.output_audio_transcript.delta",
	"response.audio_transcript.delta",
] as const;

/** Loose server frame — always has `type`; other fields are read defensively. */
export interface RealtimeServerEvent {
	type: string;
	delta?: string;
	transcript?: string;
	item_id?: string;
	name?: string;
	call_id?: string;
	arguments?: string;
	item?: { id?: string; type?: string };
	error?: { message?: string; code?: string };
	[k: string]: unknown;
}
// ── Client → server frame builders (unit-test seam) ──────────────────────────

/** `session.update` — GA nested audio config, VAD, voice, tools. */
export function buildSessionUpdate(cfg: SessionConfig): Record<string, unknown> {
	return {
		type: "session.update",
		session: {
			type: "realtime",
			model: cfg.model,
			output_modalities: ["audio"],
			instructions: cfg.instructions,
			tools: cfg.tools,
			tool_choice: "auto",
			audio: {
				input: {
					format: { type: "audio/pcm", rate: 24000 },
					transcription: { model: cfg.transcriptionModel },
					turn_detection: cfg.turnDetection,
				},
				output: {
					format: { type: "audio/pcm", rate: 24000 },
					voice: cfg.voice,
				},
			},
		},
	};
}

/** `input_audio_buffer.append` with base64 s16le audio. */
export function buildAppendAudio(base64: string): Record<string, unknown> {
	return { type: "input_audio_buffer.append", audio: base64 };
}

/** `conversation.item.truncate` — trim server history to what the user heard. */
export function buildTruncate(itemId: string, audioEndMs: number): Record<string, unknown> {
	return {
		type: "conversation.item.truncate",
		item_id: itemId,
		content_index: 0,
		audio_end_ms: Math.max(0, Math.round(audioEndMs)),
	};
}

/** `response.create`, optionally steering the reply with one-off instructions. */
export function buildCreateResponse(instructions?: string): Record<string, unknown> {
	return instructions ? { type: "response.create", response: { instructions } } : { type: "response.create" };
}

/** A `function_call_output` conversation item answering a tool call. */
export function buildFunctionCallOutput(callId: string, output: string): Record<string, unknown> {
	return {
		type: "conversation.item.create",
		item: { type: "function_call_output", call_id: callId, output },
	};
}

/**
 * An out-of-band system message item carrying context (progress/result) for the
 * host to speak. Role `system` keeps it as instruction-like context, not a user
 * turn.
 */
export function buildSystemTextItem(text: string): Record<string, unknown> {
	return {
		type: "conversation.item.create",
		item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
	};
}
