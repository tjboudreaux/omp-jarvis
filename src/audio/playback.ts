/**
 * Streaming raw-PCM playback for realtime assistant audio, plus a truncation
 * clock. Realtime output (`response.audio.delta`) is s16le mono @ 24 kHz, fed
 * to one persistent player subprocess over stdin. `flush()` kills+respawns the
 * process for instant silence on barge-in.
 *
 * Truncation accounting lives in {@link PlaybackClock}: the OS/subprocess buffers
 * ahead of realtime, so bytes-written overcounts what the user actually HEARD.
 * We estimate heard-ms as wall-clock elapsed since the item's first write,
 * capped by queued duration. This is an ESTIMATE (subprocess players expose no
 * consumed-frame callback) and can be off by up to the buffer depth.
 */
import { type PcmSink, type PlaybackProc, type PlaybackSpawn, defaultPlaybackSpawn } from "./spawn.ts";
import type { DeviceCommand, DeviceLookup } from "./devices.ts";
import { bytesToMs, playbackCommandsFor } from "./devices.ts";

/** Snapshot of what the user has heard of the current assistant audio item. */
export interface TruncationPoint {
	itemId: string;
	/** Estimated ms of this item actually played to the device. */
	playedMs: number;
}

/**
 * Per-item playback clock. Isolated from I/O so barge-in truncation math is
 * unit-testable with a fake `now`. All durations are milliseconds.
 */
export class PlaybackClock {
	#now: () => number;
	#itemId: string | null = null;
	#queuedMs = 0;
	#firstWriteAt: number | null = null;

	constructor(now: () => number = () => performance.now()) {
		this.#now = now;
	}

	/** Start a new assistant audio item; resets the clock. */
	beginItem(itemId: string): void {
		this.#itemId = itemId;
		this.#queuedMs = 0;
		this.#firstWriteAt = null;
	}

	/** Account `bytes` of s16le audio queued to the device. */
	noteWritten(bytes: number): void {
		if (this.#firstWriteAt === null) this.#firstWriteAt = this.#now();
		this.#queuedMs += bytesToMs(bytes);
	}

	get queuedMs(): number {
		return this.#queuedMs;
	}

	/** Estimated ms heard so far (elapsed since first write, capped by queued). */
	getPlayedMs(): number {
		if (this.#firstWriteAt === null) return 0;
		return Math.min(this.#now() - this.#firstWriteAt, this.#queuedMs);
	}

	/** Ms of queued audio not yet played. */
	remainingMs(): number {
		return Math.max(0, this.#queuedMs - this.getPlayedMs());
	}

	/** True while an item is set and still has unplayed audio. */
	isDraining(): boolean {
		return this.#itemId !== null && this.getPlayedMs() < this.#queuedMs;
	}

	/**
	 * Snapshot the current item + heard-ms. Callers MUST call this BEFORE
	 * `flush()`/`reset()`, which clear live state. The returned object is a plain
	 * copy and survives the flush.
	 */
	getTruncationPoint(): TruncationPoint | null {
		if (this.#itemId === null) return null;
		return { itemId: this.#itemId, playedMs: Math.round(this.getPlayedMs()) };
	}

	/** Clear all item state (on flush or when playback fully drains). */
	reset(): void {
		this.#itemId = null;
		this.#queuedMs = 0;
		this.#firstWriteAt = null;
	}
}

/** Stop respawning after this many unexpected backend deaths in the window. */
const MAX_BACKEND_DEATHS = 3;
const DEATH_WINDOW_MS = 10_000;
/** 100 ms of s16le@24k silence written at spawn to open the device early. */
export const PLAYBACK_PRIME_BYTES = 4800;

export class AudioPlayback {
	readonly clock: PlaybackClock;
	/** Called when a backend dies unexpectedly or no backend works (for notify/log). */
	onBackendTrouble: ((message: string) => void) | undefined;
	#proc: PlaybackProc | null = null;
	#sink: PcmSink | null = null;
	#candidates: DeviceCommand[] | null = null;
	#lookup: DeviceLookup;
	#spawn: PlaybackSpawn;
	#stopped = false;
	#deaths: number[] = [];

	constructor(lookup: DeviceLookup = {}, now?: () => number, spawn: PlaybackSpawn = defaultPlaybackSpawn) {
		this.#lookup = lookup;
		this.#spawn = spawn;
		this.clock = new PlaybackClock(now);
	}

	/** Spawn the first working backend. Returns false if none are available. Restart-safe. */
	start(): boolean {
		this.#stopped = false;
		this.#killProc();
		this.#candidates = null;
		this.#deaths = [];
		return this.#spawnProc();
	}

	#killProc(): void {
		const dead = this.#proc;
		this.#proc = null;
		this.#sink = null;
		try {
			dead?.kill();
		} catch {}
	}

	#spawnProc(): boolean {
		this.#candidates ??= playbackCommandsFor(this.#lookup);
		while (this.#candidates.length > 0) {
			const { cmd, args } = this.#candidates.shift()!;
			try {
				const proc = this.#spawn(cmd, args);
				this.#proc = proc;
				this.#sink = proc.stdin;
				this.#watchExit(proc);
				this.#prime(proc.stdin);
				return true;
			} catch {
				// try next candidate
			}
		}
		this.onBackendTrouble?.("No working audio playback backend (install ffmpeg or SoX).");
		return false;
	}

	/**
	 * Prime the freshly spawned player with silence so it opens the output
	 * device NOW (during /voice on or a warm respawn) instead of adding its
	 * ~200 ms device-open cost to the first audible reply. Bypasses the clock —
	 * priming silence is not part of any assistant item.
	 */
	#prime(sink: PcmSink): void {
		try {
			sink.write(new Uint8Array(PLAYBACK_PRIME_BYTES));
			const flushed = sink.flush();
			if (flushed instanceof Promise) flushed.catch(() => {});
		} catch {}
	}

	/**
	 * Backend death is otherwise silent (the UI would keep showing "speaking"
	 * with no sound): watch the process's exit and fall back to the next backend
	 * asynchronously, surfacing stderr. A kill from flush()/stop() swaps
	 * `#proc` first, so only UNEXPECTED exits (proc still current) act.
	 */
	#watchExit(proc: PlaybackProc): void {
		if (!proc.exited) return;
		void proc.exited.then(() => {
			if (this.#stopped || this.#proc !== proc) return; // expected kill/swap
			this.#proc = null;
			this.#sink = null;
			const tail = proc.stderrTail?.();
			const now = Date.now();
			this.#deaths = this.#deaths.filter((t) => now - t < DEATH_WINDOW_MS);
			this.#deaths.push(now);
			if (this.#deaths.length >= MAX_BACKEND_DEATHS) {
				this.onBackendTrouble?.(
					`Audio player keeps dying${tail ? ` (${tail})` : ""} — giving up. Check your output device.`,
				);
				return;
			}
			this.onBackendTrouble?.(`Audio player exited unexpectedly${tail ? ` (${tail})` : ""}; switching backend.`);
			this.#candidates = null;
			this.#spawnProc();
		});
	}

	/** Mark the start of a new assistant audio item (from response.output_item.added). */
	beginItem(itemId: string): void {
		this.clock.beginItem(itemId);
	}

	/** Queue a raw s16le PCM chunk and account it against the clock. */
	write(pcm: Buffer): void {
		if (this.#stopped) return;
		if (!this.#sink) return;
		const sink = this.#sink;
		try {
			sink.write(pcm);
			const flushed = sink.flush();
			// FileSink.flush can reject asynchronously (broken pipe after backend
			// death). Treat it like a death signal; #watchExit handles the respawn,
			// this just prevents an unhandled rejection.
			if (flushed instanceof Promise) flushed.catch(() => {});
			this.clock.noteWritten(pcm.length);
		} catch {
			// synchronous write failure: backend died mid-write — respawn and replay once
			this.#candidates = null;
			if (this.#spawnProc() && this.#sink) {
				try {
					this.#sink.write(pcm);
					const flushed = this.#sink.flush();
					if (flushed instanceof Promise) flushed.catch(() => {});
					this.clock.noteWritten(pcm.length);
				} catch {}
			}
		}
	}

	getTruncationPoint(): TruncationPoint | null {
		return this.clock.getTruncationPoint();
	}

	isDraining(): boolean {
		return this.clock.isDraining();
	}

	remainingMs(): number {
		return this.clock.remainingMs();
	}

	/** Instant silence: drop queued audio, kill+respawn the player, reset the clock. */
	flush(): void {
		if (this.#stopped) return;
		this.#killProc();
		this.clock.reset();
		// Warm respawn so the next audio delta plays without spawn latency.
		this.#candidates = null;
		this.#spawnProc();
	}

	/** Terminate playback entirely. */
	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#killProc();
		this.clock.reset();
	}
}
