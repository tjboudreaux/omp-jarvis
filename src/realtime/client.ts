/**
 * OpenAI Realtime WebSocket client. Owns the socket, sends client frames, and
 * dispatches the server-event subset to typed callbacks. Uses Bun's global
 * WebSocket (headers via the options bag); no `ws` dependency.
 *
 * Assistant-item tracking for truncation: the active item id is recorded from
 * `response.output_item.added` (or the first audio delta) and the playback clock
 * is started via `beginItem`. It is deliberately NOT cleared on `response.done`
 * (audio is still draining) — the controller clears it on drain or flush.
 */
import {
	ASSISTANT_TRANSCRIPT_DELTA_TYPES,
	AUDIO_DELTA_TYPES,
	AUDIO_DONE_TYPES,
	buildAppendAudio,
	buildCreateResponse,
	buildFunctionCallOutput,
	buildSessionUpdate,
	buildSystemTextItem,
	buildTruncate,
	type RealtimeServerEvent,
	type SessionConfig,
} from "./protocol.ts";

export interface RealtimeCallbacks {
	onOpen(): void;
	onSessionReady(): void;
	onItemStarted(itemId: string): void;
	onAudioDelta(pcm: Buffer, itemId: string | undefined): void;
	onAudioDone(): void;
	onSpeechStarted(): void;
	/** Server VAD detected end-of-speech — the turn is committed, reply incoming. */
	onSpeechStopped(): void;
	onUserTranscript(text: string, final: boolean): void;
	onAssistantTranscript(text: string): void;
	onFunctionCall(name: string, args: Record<string, unknown>, callId: string): void;
	onResponseDone(): void;
	onError(message: string): void;
	onClose(): void;
}

export interface RealtimeConnectOptions {
	apiKey: string;
	config: SessionConfig;
}

const REALTIME_URL = "wss://api.openai.com/v1/realtime";

export class RealtimeClient {
	#ws: WebSocket | null = null;
	#cb: RealtimeCallbacks;
	#config: SessionConfig | null = null;
	#currentItemId: string | undefined;
	#startedItemId: string | undefined;
	/** A response is currently generating (response.created … response.done). */
	#responseActive = false;
	/** Deferred response.create: undefined = none, null = create without instructions. */
	#pendingCreate: string | null | undefined;

	constructor(callbacks: RealtimeCallbacks) {
		this.#cb = callbacks;
	}

	/** Open the socket and configure the session once it is created. */
	connect(opts: RealtimeConnectOptions): void {
		this.#config = opts.config;
		const url = `${REALTIME_URL}?model=${encodeURIComponent(opts.config.model)}`;
		const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${opts.apiKey}` } } as unknown as string[]);
		this.#ws = ws;
		ws.addEventListener("open", () => this.#cb.onOpen());
		ws.addEventListener("message", (ev: MessageEvent) => this.#onMessage(ev));
		ws.addEventListener("error", () => this.#cb.onError("WebSocket error"));
		ws.addEventListener("close", () => this.#cb.onClose());
	}

	/** Re-send session config (e.g. after a VAD/mode change; model/voice need reconnect). */
	updateSession(config: SessionConfig): void {
		this.#config = config;
		this.#send(buildSessionUpdate(config));
	}

	get currentItemId(): string | undefined {
		return this.#currentItemId;
	}

	appendAudio(base64: string): void {
		this.#send(buildAppendAudio(base64));
	}

	commitInput(): void {
		this.#send({ type: "input_audio_buffer.commit" });
	}

	/**
	 * Cancel the in-flight response. Gated on the response lifecycle: barge-ins
	 * in the drain window (response.done already arrived, audio still playing
	 * from the local buffer) have nothing to cancel, and the server rejects the
	 * frame with "no active response found". Flush + truncate still apply there.
	 */
	cancelResponse(): void {
		if (!this.#responseActive) return;
		this.#send({ type: "response.cancel" });
	}

	/** Trim server history for `itemId` to the audio the user actually heard. */
	truncateAssistant(itemId: string, audioEndMs: number): void {
		this.#send(buildTruncate(itemId, audioEndMs));
	}

	/**
	 * Request a model response. The Realtime API REJECTS response.create while
	 * another response is generating — which is exactly when the bridge wants to
	 * speak (a tool-call ack fires before its own response.done; progress notes
	 * land mid-utterance). Instead of letting the server drop those (silent
	 * coding turns), defer to response.done. Latest-wins: a newer request
	 * (e.g. the final result relay) supersedes a stale queued progress note.
	 */
	createResponse(instructions?: string): void {
		if (this.#responseActive) {
			this.#pendingCreate = instructions ?? null;
			return;
		}
		this.#responseActive = true;
		this.#send(buildCreateResponse(instructions));
	}

	sendFunctionCallOutput(callId: string, output: string): void {
		this.#send(buildFunctionCallOutput(callId, output));
	}

	sendSystemText(text: string): void {
		this.#send(buildSystemTextItem(text));
	}

	close(): void {
		const ws = this.#ws;
		this.#ws = null;
		try {
			ws?.close();
		} catch {}
	}

	#send(frame: Record<string, unknown>): void {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return;
		try {
			ws.send(JSON.stringify(frame));
		} catch {}
	}

	/** Track a new assistant audio item and start its clock exactly once. */
	#beginItemOnce(id: string): void {
		this.#currentItemId = id;
		if (id === this.#startedItemId) return;
		this.#startedItemId = id;
		this.#cb.onItemStarted(id);
	}

	#onMessage(ev: MessageEvent): void {
		let msg: RealtimeServerEvent;
		try {
			msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
		} catch {
			return;
		}
		const t = msg.type;

		if (t === "session.created") {
			if (this.#config) this.#send(buildSessionUpdate(this.#config));
			return;
		}
		if (t === "session.updated") {
			this.#cb.onSessionReady();
			return;
		}
		if (t === "response.created") {
			// Covers VAD auto-created responses too, not just our own creates.
			this.#responseActive = true;
			return;
		}
		if (t === "response.output_item.added") {
			// Only assistant message items carry audio; function_call items must not
			// hijack the truncation clock. Start the clock early for message items.
			const item = msg.item;
			if (item?.id && item.type === "message") this.#beginItemOnce(item.id);
			return;
		}
		if ((AUDIO_DELTA_TYPES as readonly string[]).includes(t)) {
			const id = msg.item_id ?? this.#currentItemId;
			// Fallback: if output_item.added was missed/non-message, the first audio
			// delta is definitively audio — begin the clock here.
			if (id) this.#beginItemOnce(id);
			if (typeof msg.delta === "string") {
				this.#cb.onAudioDelta(Buffer.from(msg.delta, "base64"), this.#currentItemId);
			}
			return;
		}
		if ((AUDIO_DONE_TYPES as readonly string[]).includes(t)) {
			this.#cb.onAudioDone();
			return;
		}
		if (t === "input_audio_buffer.speech_started") {
			this.#cb.onSpeechStarted();
			return;
		}
		if (t === "input_audio_buffer.speech_stopped") {
			this.#cb.onSpeechStopped();
			return;
		}
		if (t === "conversation.item.input_audio_transcription.delta") {
			if (typeof msg.delta === "string") this.#cb.onUserTranscript(msg.delta, false);
			return;
		}
		if (t === "conversation.item.input_audio_transcription.completed") {
			if (typeof msg.transcript === "string") this.#cb.onUserTranscript(msg.transcript, true);
			return;
		}
		if ((ASSISTANT_TRANSCRIPT_DELTA_TYPES as readonly string[]).includes(t)) {
			if (typeof msg.delta === "string") this.#cb.onAssistantTranscript(msg.delta);
			return;
		}
		if (t === "response.function_call_arguments.done") {
			let args: Record<string, unknown> = {};
			try {
				args = msg.arguments ? JSON.parse(msg.arguments) : {};
			} catch {}
			if (msg.name && msg.call_id) this.#cb.onFunctionCall(msg.name, args, msg.call_id);
			return;
		}
		if (t === "response.done") {
			this.#responseActive = false;
			if (this.#pendingCreate !== undefined) {
				const instructions = this.#pendingCreate;
				this.#pendingCreate = undefined;
				this.#responseActive = true;
				this.#send(buildCreateResponse(instructions ?? undefined));
			}
			this.#cb.onResponseDone();
			return;
		}
		if (t === "error") {
			this.#cb.onError(msg.error?.message ?? "realtime error");
			return;
		}
	}
}
