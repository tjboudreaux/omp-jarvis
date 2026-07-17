/**
 * VoiceController — the session-scoped state machine that wires audio ↔ realtime
 * ↔ omp. States: off → connecting → listening ↔ speaking, with a `delegating`
 * overlay while omp runs a coding turn.
 *
 * Key behaviors (see plan):
 * - speaking → listening transitions on playback DRAIN or barge-in flush, never
 *   on response.done (audio is still buffered).
 * - barge-in snapshots the truncation point BEFORE flush, then cancel + truncate.
 * - built-in Kokoro TTS is suppressed (settings override) while voice is on.
 * - PTT key-down barges in before opening the mic (speakerphone-safe).
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AudioCapture } from "./audio/capture.ts";
import { AudioPlayback } from "./audio/playback.ts";
import { type EarconName, earconDurationMs, renderEarcon } from "./audio/earcons.ts";
import { isKeyRelease, isKittyProtocolActive, type KeyId, matchesKey, parseKey } from "@oh-my-pi/pi-tui";
import { type BridgeClient, DelegationBridge } from "./bridge/delegate.ts";
import { loadVoiceConfig, type VoiceConfig } from "./config.ts";
import pkg from "../package.json";
import { acquireVoiceLock, defaultLockOps, type LockOps, releaseVoiceLock } from "./lock.ts";
import { normalizeKittyEventType, PushToTalk } from "./ptt.ts";
import { RealtimeClient, type RealtimeCallbacks } from "./realtime/client.ts";
import { BRIDGE_TOOLS, HOST_INSTRUCTIONS } from "./realtime/instructions.ts";
import type { RealtimeVad, SessionConfig } from "./realtime/protocol.ts";
import { renderVoicePanel, statusBadge, type VoiceUiState, type VoiceView } from "./ui/widget.ts";

const VERSION: string = pkg.version;

const WIDGET_KEY = "voice";
const DRAIN_POLL_MS = 120;
const MAX_RECONNECTS = 3;

export class VoiceController {
	#pi: ExtensionAPI;
	#ctx: ExtensionContext | undefined;
	#config: VoiceConfig;

	#state: VoiceUiState = "off";
	#capture: AudioCapture | undefined;
	#playback: AudioPlayback | undefined;
	#client: RealtimeClient | undefined;
	#bridge: DelegationBridge | undefined;
	#ptt: PushToTalk | undefined;

	#responseActive = false;
	#speakStartMs = 0;
	#pttActive = false;
	#drainTimer: Timer | undefined;
	#tickTimer: Timer | undefined;
	#intentionalClose = false;
	#reconnects = 0;
	#ttsWasEnabled: boolean | undefined;
	#lock: LockOps = defaultLockOps();

	#userTranscript = "";
	#assistantTranscript = "";
	#delegating = false;
	#delegateTask: string | undefined;
	#delegateStartMs = 0;
	/** Wall-clock when the user's turn was committed (VAD end-of-speech / PTT release). */
	#turnCommittedAt: number | undefined;
	/** Last measured speech-end → first-audible-write latency, for /voice status. */
	#lastTtfaMs: number | undefined;
	/** Throttle for surfacing realtime errors to the UI (max one notify per 10s). */
	#lastErrorNotifyAt = 0;
	/** Recent playback-interrupting barge-ins (echo-loop self-diagnosis). */
	#bargeInTimes: number[] = [];
	#echoWarned = false;
	#toolPhrase: string | undefined;
	/** Plan mode detection (system-prompt marker), refreshed per turn/delegation. */
	#planMode = false;

	constructor(pi: ExtensionAPI, config: VoiceConfig) {
		this.#pi = pi;
		this.#config = config;
	}

	get config(): VoiceConfig {
		return this.#config;
	}
	isOn(): boolean {
		return this.#state !== "off";
	}
	setCtx(ctx: ExtensionContext): void {
		this.#ctx = ctx;
	}

	status(): string {
		if (this.#state === "off") return "Voice is off. Run /voice on to start.";
		const ttfa = this.#lastTtfaMs !== undefined ? ` · last reply ${this.#lastTtfaMs}ms speech→audio` : "";
		return `${statusBadge(this.#view())} · v${VERSION}${ttfa}`;
	}

	/**
	 * Re-resolve voice.json/env and apply (/voice reload). Config is otherwise
	 * read once per process; bridge/session parameters are captured at start(),
	 * so a live session restarts cleanly to pick everything up.
	 */
	async reloadConfig(ctx: ExtensionContext): Promise<void> {
		const wasOn = this.isOn();
		if (wasOn) this.stop();
		this.#config = loadVoiceConfig({ cwd: ctx.cwd });
		ctx.ui.notify(
			`Voice config reloaded — pttKey: ${this.#config.pttKey} · mode: ${this.#config.mode} · model: ${this.#config.model}`,
			"info",
		);
		if (wasOn) await this.start(ctx);
	}

	// ── lifecycle ──────────────────────────────────────────────────────────────

	async start(ctx: ExtensionContext): Promise<void> {
		this.#ctx = ctx;
		if (this.#state !== "off") {
			ctx.ui.notify("Voice is already on.", "info");
			return;
		}

		// One mic + one speaker per machine: refuse if another omp session already
		// runs voice (a single utterance would drive two agents and two replies).
		// A stale lock from a hard-killed session (dead pid) is stolen silently.
		const lock = acquireVoiceLock(this.#lock);
		if (!lock.ok) {
			ctx.ui.notify(
				`Voice is already active in another omp session (pid ${lock.holderPid}). Run /voice off there first.`,
				"error",
			);
			return;
		}

		// Built-in TTS ownership: suppress the Kokoro vocalizer so only the realtime
		// host speaks. Deterministic refuse if the override can't take effect.
		const settings = this.#pi.pi.settings;
		this.#ttsWasEnabled = settings.get("speech.enabled");
		if (this.#ttsWasEnabled) {
			settings.override("speech.enabled", false);
			if (settings.get("speech.enabled")) {
				ctx.ui.notify(
					"Disable built-in speech first: set speech.enabled=false in ~/.omp/agent/config.yml, then /voice on",
					"error",
				);
				this.#ttsWasEnabled = undefined;
				return;
			}
		}

		const apiKey = (await ctx.modelRegistry.getApiKeyForProvider("openai")) ?? Bun.env.OPENAI_API_KEY;
		if (!apiKey) {
			ctx.ui.notify("No OpenAI API key. Set OPENAI_API_KEY or log in to OpenAI, then /voice on.", "error");
			this.#restoreTts();
			return;
		}

		this.#state = "connecting";
		this.#reconnects = 0;
		this.#intentionalClose = false;

		this.#playback = new AudioPlayback();
		this.#playback.onBackendTrouble = (msg) => {
			this.#pi.logger.warn?.("voice: playback backend", { msg });
			this.#ctx?.ui.notify(msg, "warning");
			this.#earcon("error");
		};
		if (!this.#playback.start()) {
			ctx.ui.notify("No audio player found. Install ffmpeg (or SoX) and retry.", "error");
			return this.#teardown();
		}
		this.#capture = new AudioCapture();
		if (!this.#capture.start((pcm) => this.#onFrame(pcm))) {
			ctx.ui.notify("No microphone recorder found. Install ffmpeg (or SoX) and retry.", "error");
			return this.#teardown();
		}

		const adapter: BridgeClient = {
			sendFunctionCallOutput: (c, o) => this.#client?.sendFunctionCallOutput(c, o),
			createResponse: (i) => this.#client?.createResponse(i),
			sendSystemText: (t) => this.#client?.sendSystemText(t),
		};
		this.#bridge = new DelegationBridge({
			client: adapter,
			sendUserMessage: (text, options) => this.#pi.sendUserMessage(text, options),
			abortAgent: () => this.#ctx?.abort(),
			// Always read fresh at the moment of delegation: the user may have
			// toggled /plan between turns. The marker is core's plan-mode-active
			// system prompt; extensions have no direct PlanModeState access.
			isPlanMode: () => {
				this.#refreshPlanMode();
				return this.#planMode;
			},
			stopWords: this.#config.stopWords,
			minTurnMs: this.#config.progress.minTurnMs,
			cadenceMs: this.#config.progress.cadenceMs,
			earlyRelayChars: this.#config.progress.earlyRelayChars,
			onDelegatingChange: (active, task) => this.#onDelegatingChange(active, task),
			onToolStatus: (phrase) => {
				this.#toolPhrase = phrase;
				this.#render();
			},
		});

		this.#client = new RealtimeClient(this.#callbacks());
		this.#client.connect({ apiKey, config: this.#sessionConfig() });

		if (this.#config.mode === "ptt") this.#installPtt();
		if (this.#config.mode === "vad") {
			ctx.ui.notify(`Voice on (v${VERSION}, always-listening). Use headphones — open speakers can self-trigger.`, "info");
		}
		this.#refreshPlanMode();
		this.#render();
	}

	stop(): void {
		if (this.#state === "off") return;
		this.#intentionalClose = true;
		// Farewell tone: detach the player from teardown so the cue isn't killed
		// mid-note; it self-terminates right after the tone finishes. Skipped while
		// the assistant is speaking (instant silence is the correct behavior there).
		const pb = this.#playback;
		if (pb && this.#config.earcons.enabled && this.#state !== "speaking") {
			pb.write(renderEarcon("off", this.#config.earcons.volume));
			this.#playback = undefined;
			setTimeout(() => pb.stop(), earconDurationMs("off") + 150);
		}
		this.#teardown();
	}

	/**
	 * Play a state cue. Suppressed while the assistant is speaking so tone bytes
	 * never mix into an assistant utterance or pollute the truncation clock's
	 * active item (the clock is reset by beginItem before each new response).
	 */
	#earcon(name: EarconName): void {
		if (!this.#config.earcons.enabled || !this.#playback) return;
		if (this.#state === "speaking") return;
		this.#playback.write(renderEarcon(name, this.#config.earcons.volume));
	}

	#teardown(): void {
		this.#capture?.stop();
		this.#playback?.stop();
		this.#client?.close();
		this.#ptt?.dispose();
		this.#stopTimers();
		this.#capture = undefined;
		this.#playback = undefined;
		this.#client = undefined;
		this.#bridge = undefined;
		this.#ptt = undefined;
		this.#restoreTts();
		releaseVoiceLock(this.#lock);
		this.#state = "off";
		this.#delegating = false;
		this.#toolPhrase = undefined;
		this.#userTranscript = "";
		this.#assistantTranscript = "";
		const ui = this.#ctx?.ui;
		ui?.setWidget(WIDGET_KEY, undefined);
	}

	#restoreTts(): void {
		if (this.#ttsWasEnabled) this.#pi.pi.settings.clearOverride("speech.enabled");
		this.#ttsWasEnabled = undefined;
	}

	/**
	 * Detect plan mode from the effective system prompt (core injects
	 * "Plan mode is active" while it is on). Extensions have no direct
	 * PlanModeState access; this marker is the stable observable.
	 */
	#refreshPlanMode(): void {
		try {
			this.#planMode = this.#ctx?.getSystemPrompt().some((s) => s.includes("Plan mode is active")) ?? false;
		} catch {
			this.#planMode = false;
		}
	}

	// ── config mutations (/voice ...) ────────────────────────────────────────────

	async setMode(ctx: ExtensionContext, mode: VoiceConfig["mode"]): Promise<void> {
		this.#config.mode = mode;
		if (!this.isOn()) return;
		this.#client?.updateSession(this.#sessionConfig());
		if (mode === "ptt") this.#installPtt();
		else {
			this.#ptt?.dispose();
			this.#ptt = undefined;
		}
		ctx.ui.notify(
			mode === "ptt"
				? `Voice mode: ptt — hold ${this.#config.pttKey} to talk (press to toggle on terminals without key-release events).`
				: "Voice mode: vad (always-listening — use headphones).",
			"info",
		);
		this.#render();
	}

	async setModel(ctx: ExtensionContext, model: string): Promise<void> {
		this.#config.model = model;
		await this.#reconnectForConfig(ctx, `model → ${model}`);
	}

	async setVoice(ctx: ExtensionContext, voice: string): Promise<void> {
		this.#config.voice = voice;
		await this.#reconnectForConfig(ctx, `voice → ${voice}`);
	}

	// model and voice cannot change on a live session — restart cleanly.
	async #reconnectForConfig(ctx: ExtensionContext, label: string): Promise<void> {
		if (!this.isOn()) {
			ctx.ui.notify(`Set ${label}.`, "info");
			return;
		}
		this.stop();
		await this.start(ctx);
		ctx.ui.notify(`Applied ${label}.`, "info");
	}

	// ── realtime callbacks ───────────────────────────────────────────────────────

	#callbacks(): RealtimeCallbacks {
		return {
			onOpen: () => {},
			onSessionReady: () => {
				this.#reconnects = 0;
				this.#state = "listening";
				this.#earcon("ready");
				this.#render();
			},
			onItemStarted: (id) => {
				this.#playback?.beginItem(id);
				this.#responseActive = true;
				this.#speakStartMs = Date.now();
			},
			onAudioDelta: (pcm) => {
				if (this.#turnCommittedAt !== undefined) {
					this.#lastTtfaMs = Date.now() - this.#turnCommittedAt;
					this.#turnCommittedAt = undefined;
					this.#pi.logger.debug?.("voice: speech-end → first audio", { ms: this.#lastTtfaMs });
				}
				this.#playback?.write(pcm);
				if (this.#state !== "speaking") {
					this.#state = "speaking";
					this.#startDrainWatch();
					this.#render();
				}
			},
			onAudioDone: () => {},
			onResponseDone: () => {
				this.#responseActive = false;
				// A response that produced no audio would strand "thinking" — recover.
				if (this.#state === "thinking") {
					this.#state = "listening";
					this.#render();
				}
			},
			// Server VAD detected voice: barge in if the assistant was speaking, and
			// show the user their speech IS being heard (listening vs hearing is the
			// difference between "waiting for you" and "capturing your turn").
			onSpeechStarted: () => {
				this.#bargeIn();
				if (this.#state === "listening" || this.#state === "thinking") {
					this.#state = "hearing";
					this.#render();
				}
			},
			// End-of-speech in VAD mode: the turn is committed, a reply is coming —
			// the "got it" tick plus the ◆ thinking badge make the wait legible.
			onSpeechStopped: () => {
				this.#turnCommittedAt = Date.now();
				if (this.#config.mode === "vad") this.#earcon("commit");
				if (this.#state === "hearing" || this.#state === "listening") {
					this.#state = "thinking";
					this.#render();
				}
			},
			onUserTranscript: (text, final) => {
				this.#userTranscript = text;
				this.#render();
				this.#bridge?.onUserTranscript(text, final);
			},
			onAssistantTranscript: (text) => {
				this.#assistantTranscript += text;
				this.#render();
			},
			onFunctionCall: (name, args, callId) => {
				this.#bridge?.handleFunctionCall(name, args, callId);
			},
			onError: (message) => {
				this.#pi.logger.warn?.("voice: realtime error", { message });
				// Surface to the user (throttled): silent drops here were how broken
				// response.creates turned into unexplained minute-long silences.
				const now = Date.now();
				if (now - this.#lastErrorNotifyAt > 10_000) {
					this.#lastErrorNotifyAt = now;
					this.#ctx?.ui.notify(`Voice: ${message}`, "warning");
				}
			},
			onClose: () => this.#onClose(),
		};
	}

	#bargeIn(): void {
		if (this.#state !== "speaking" || !this.#playback || !this.#client) return;
		const mark = this.#playback.getTruncationPoint(); // BEFORE flush
		this.#playback.flush();
		this.#client.cancelResponse();
		if (mark) this.#client.truncateAssistant(mark.itemId, mark.playedMs);
		this.#responseActive = false;
		this.#state = "listening";
		this.#stopDrainWatch();
		this.#assistantTranscript = "";
		this.#detectEchoLoop();
		this.#render();
	}

	/**
	 * Self-diagnose the open-speaker echo loop: the assistant's own audio
	 * re-entering the mic triggers VAD, which barges in and silences the reply —
	 * heard by the user as replies that cut out or "never arrive". Deliberate
	 * interruptions are occasional; echo self-triggering is rapid-fire. Three
	 * playback interruptions within 30s in VAD mode ⇒ tell the user what is
	 * happening and how to fix it, once per session.
	 */
	#detectEchoLoop(): void {
		if (this.#config.mode !== "vad" || this.#echoWarned) return;
		const now = Date.now();
		this.#bargeInTimes = this.#bargeInTimes.filter((t) => now - t < 30_000);
		this.#bargeInTimes.push(now);
		if (this.#bargeInTimes.length >= 3) {
			this.#echoWarned = true;
			this.#ctx?.ui.notify(
				"Voice keeps interrupting itself — this is speaker echo re-triggering the mic. Use headphones, or /voice mode ptt for open speakers.",
				"warning",
			);
		}
	}

	#onClose(): void {
		if (this.#intentionalClose || this.#state === "off") return;
		if (this.#reconnects >= MAX_RECONNECTS) {
			this.#earcon("error");
			this.#ctx?.ui.notify("Voice disconnected. Run /voice on to retry.", "error");
			this.#teardown();
			return;
		}
		this.#reconnects += 1;
		this.#ctx?.ui.notify(`Voice reconnecting (${this.#reconnects}/${MAX_RECONNECTS})…`, "warning");
		this.#state = "connecting";
		this.#render();
		const apiKeyPromise = this.#ctx
			? this.#ctx.modelRegistry.getApiKeyForProvider("openai")
			: Promise.resolve(undefined);
		void apiKeyPromise.then((key) => {
			const apiKey = key ?? Bun.env.OPENAI_API_KEY;
			if (!apiKey || this.#state === "off") return;
			this.#client = new RealtimeClient(this.#callbacks());
			this.#client.connect({ apiKey, config: this.#sessionConfig() });
		});
	}

	// ── audio input ──────────────────────────────────────────────────────────────

	#onFrame(pcm: Buffer): void {
		if (!this.#client) return;
		if (this.#config.mode === "ptt" && !this.#pttActive) return;
		// echo guard: drop the first holdMs of each assistant utterance so the
		// speaker onset (open-air setups) is less likely to self-trigger VAD.
		const hold = this.#config.echoGuard.holdMs;
		if (hold > 0 && this.#state === "speaking" && Date.now() - this.#speakStartMs < hold) return;
		this.#client.appendAudio(pcm.toString("base64"));
	}

	#installPtt(): void {
		if (!this.#ctx) return;
		this.#ptt?.dispose();
		this.#ptt = new PushToTalk(this.#pttKeys(), {
			onPressStart: () => {
				// speakerphone-safe: interrupt any playback before opening the mic
				this.#bargeIn();
				this.#pttActive = true;
				this.#render();
			},
			onPressEnd: () => {
				this.#turnCommittedAt = Date.now();
				this.#earcon("commit");
				this.#pttActive = false;
				this.#client?.commitInput();
				this.#client?.createResponse();
				if (this.#state === "listening") this.#state = "thinking";
				this.#render();
			},
		});
		this.#ptt.install((handler) => this.#ctx!.ui.onTerminalInput(handler));
	}

	/** config.pttKey is a comma-separated list of KeyIds; invalid names are inert. */
	#pttKeys(): KeyId[] {
		return this.#config.pttKey
			.split(",")
			.map((k) => k.trim())
			.filter(Boolean) as KeyId[];
	}

	/**
	 * 10-second raw-key diagnostic (/voice keytest): shows exactly what bytes the
	 * terminal delivers per keypress, how pi-tui parses them, and whether they
	 * match the configured PTT bindings — turns "the key doesn't work" from a
	 * guessing game into one observation.
	 */
	keyTest(ctx: ExtensionContext): void {
		const keys = this.#pttKeys();
		// Suspend the PTT handler for the window: it registered earlier in the
		// listener chain and CONSUMES matching chords, so the test would otherwise
		// never see the very key it exists to diagnose.
		const hadPtt = this.#ptt !== undefined;
		this.#ptt?.dispose();
		this.#ptt = undefined;
		ctx.ui.notify(
			`Key test (10s): press your PTT chord. Bindings: ${keys.join(", ")} · kitty protocol: ${isKittyProtocolActive()}`,
			"info",
		);
		const off = ctx.ui.onTerminalInput((data) => {
			const hex = Array.from(data, (c) => (c.codePointAt(0) ?? 0).toString(16).padStart(2, "0")).join(" ");
			const release = isKeyRelease(data);
			const base = release ? normalizeKittyEventType(data) : data;
			const parsed = parseKey(base) ?? "?";
			const match = keys.some((k) => matchesKey(base, k));
			ctx.ui.notify(
				`key [${hex}] → ${parsed}${release ? " (release)" : ""} · matches PTT: ${match}`,
				match ? "info" : "warning",
			);
			return undefined; // observe only — never consume during the test
		});
		setTimeout(() => {
			off();
			if (hadPtt && this.isOn() && this.#config.mode === "ptt") this.#installPtt();
			this.#ctx?.ui.notify("Key test ended.", "info");
		}, 10_000);
	}

	// ── delegation view ──────────────────────────────────────────────────────────

	#onDelegatingChange(active: boolean, task?: string): void {
		this.#delegating = active;
		this.#delegateTask = task;
		if (active) {
			this.#delegateStartMs = Date.now();
			this.#bridge?.markTurnStart();
			this.#startTick();
		} else {
			this.#toolPhrase = undefined;
			this.#stopTick();
		}
		this.#render();
	}

	// forwarded from pi.on in extension.ts
	onTurnStart(): void {
		this.#refreshPlanMode();
		this.#render();
		this.#bridge?.markTurnStart();
	}
	onToolApprovalRequested(toolName: string, reason?: string): void {
		this.#bridge?.onApprovalRequested(toolName, reason);
	}
	onToolExecStart(toolName: string, args: unknown, intent?: string, toolCallId?: string): void {
		this.#bridge?.onToolStart(toolName, args, intent, toolCallId);
	}
	onToolExecEnd(toolCallId: string | undefined, isError: boolean): void {
		this.#bridge?.onToolEnd(toolCallId, isError);
	}
	onAssistantMessageStart(): void {
		this.#bridge?.onAssistantMessageStart();
	}
	onAssistantTextDelta(delta: string): void {
		this.#bridge?.onAssistantDelta(delta);
	}
	onAgentEnd(): void {
		this.#bridge?.onAgentEnd();
	}

	// ── timers ───────────────────────────────────────────────────────────────────

	#startDrainWatch(): void {
		if (this.#drainTimer) return;
		this.#drainTimer = setInterval(() => {
			if (!this.#playback) return this.#stopDrainWatch();
			if (!this.#responseActive && this.#playback.remainingMs() <= 0) {
				if (this.#state === "speaking") {
					this.#state = "listening";
					this.#render();
				}
				this.#stopDrainWatch();
			}
		}, DRAIN_POLL_MS);
	}
	#stopDrainWatch(): void {
		clearInterval(this.#drainTimer);
		this.#drainTimer = undefined;
	}
	#startTick(): void {
		if (this.#tickTimer) return;
		this.#tickTimer = setInterval(() => this.#render(), 1000);
	}
	#stopTick(): void {
		clearInterval(this.#tickTimer);
		this.#tickTimer = undefined;
	}
	#stopTimers(): void {
		this.#stopDrainWatch();
		this.#stopTick();
	}

	// ── config → wire, view → UI ──────────────────────────────────────────────────

	#sessionConfig(): SessionConfig {
		const c = this.#config;
		const turnDetection: RealtimeVad | null =
			c.mode === "vad"
				? {
						type: "server_vad",
						threshold: c.vad.threshold,
						prefix_padding_ms: c.vad.prefix_padding_ms,
						silence_duration_ms: c.vad.silence_duration_ms,
						create_response: true,
						interrupt_response: false,
					}
				: null;
		return {
			model: c.model,
			voice: c.voice,
			instructions: HOST_INSTRUCTIONS,
			transcriptionModel: c.transcriptionModel,
			turnDetection,
			tools: BRIDGE_TOOLS,
		};
	}

	#view(): VoiceView {
		return {
			state: this.#state,
			model: this.#config.model,
			mode: this.#config.mode,
			delegating: this.#delegating,
			// VAD always captures while on; PTT captures only while the key is held.
			capturing: this.#config.mode === "ptt" ? this.#pttActive : true,
			planMode: this.#planMode || undefined,
			userTranscript: this.#userTranscript || undefined,
			assistantTranscript: this.#assistantTranscript || undefined,
			toolPhrase: this.#toolPhrase,
			elapsedMs: this.#delegating ? Date.now() - this.#delegateStartMs : undefined,
		};
	}

	#render(): void {
		const ui = this.#ctx?.ui;
		if (!ui) return;
		if (this.#state === "off") {
			ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const view = this.#view();
		// One coherent HUD pinned directly BELOW the editor: badge line + deltas.
		// Nothing in omp's layout renders between the editor and the below-editor
		// widget, so chat text / ask dialogs / loaders can never interleave with it
		// (they did when the badge lived on the above-editor hook-status line).
		ui.setWidget(WIDGET_KEY, [statusBadge(view), ...renderVoicePanel(view)], { placement: "belowEditor" });
	}
}
