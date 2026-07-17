/**
 * Microphone capture: spawns the first working recorder subprocess and streams
 * raw s16le mono @ 24 kHz frames to a callback. Odd trailing bytes are carried
 * across chunks so every emitted frame is whole-sample aligned (the realtime
 * API rejects half samples).
 *
 * Restart-safe with generation guarding: each pump captures the generation it
 * was started under; `start()`/`stop()` bump the generation, so a killed
 * recorder's buffered tail can never invoke the current session's callback.
 */
import { captureCommandsFor, type DeviceLookup } from "./devices.ts";
import { type CaptureProc, type CaptureSpawn, defaultCaptureSpawn } from "./spawn.ts";

export type AudioFrameHandler = (pcm: Buffer) => void;

/** Split `chunk` (prefixed with any carried byte) into a whole-sample frame + new carry. */
export function alignEvenFrame(carry: Buffer | null, chunk: Buffer): { frame: Buffer; carry: Buffer | null } {
	let buf: Buffer = carry && carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
	if (buf.length % 2 === 1) {
		const tail = Buffer.from(buf.subarray(buf.length - 1));
		buf = buf.subarray(0, buf.length - 1);
		return { frame: buf, carry: tail };
	}
	return { frame: buf, carry: null };
}

export class AudioCapture {
	#proc: CaptureProc | null = null;
	#gen = 0;
	#lookup: DeviceLookup;
	#spawn: CaptureSpawn;

	constructor(lookup: DeviceLookup = {}, spawn: CaptureSpawn = defaultCaptureSpawn) {
		this.#lookup = lookup;
		this.#spawn = spawn;
	}

	/** Spawn the first available recorder and pump frames. Returns false if none spawn. Restart-safe. */
	start(onFrame: AudioFrameHandler): boolean {
		const gen = ++this.#gen; // invalidates any prior pump
		this.#killProc();
		for (const { cmd, args } of captureCommandsFor(this.#lookup)) {
			try {
				const proc = this.#spawn(cmd, args);
				this.#proc = proc;
				void this.#pump(proc.stdout, onFrame, gen);
				return true;
			} catch {
				// try next backend
			}
		}
		return false;
	}

	#killProc(): void {
		const dead = this.#proc;
		this.#proc = null;
		try {
			dead?.kill();
		} catch {}
	}

	async #pump(stream: ReadableStream<Uint8Array>, onFrame: AudioFrameHandler, gen: number): Promise<void> {
		const reader = stream.getReader();
		let carry: Buffer | null = null;
		try {
			while (this.#gen === gen) {
				const { done, value } = await reader.read();
				if (done || this.#gen !== gen) break;
				if (!value || value.length === 0) continue;
				const aligned = alignEvenFrame(carry, Buffer.from(value));
				carry = aligned.carry;
				// Re-check generation: a restart/stop between read() and here must not
				// leak this (possibly stale) recorder's frame into the live session.
				if (aligned.frame.length > 0 && this.#gen === gen) onFrame(aligned.frame);
			}
		} catch {
			// reader torn down on stop()
		} finally {
			try {
				reader.releaseLock();
			} catch {}
		}
	}

	stop(): void {
		this.#gen++; // invalidate the running pump
		this.#killProc();
	}
}
