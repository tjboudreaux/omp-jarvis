/**
 * Earcons: short synthesized PCM cues for voice-session state changes. A voice
 * interface's primary feedback channel is audio — a rising two-tone for "I'm
 * listening", a tick for "got it, thinking", a falling two-tone for "off", a
 * low double-blip for errors. All are generated in-process as s16le mono
 * @ 24 kHz (the playback wire format), with short raised-cosine fades so they
 * never click.
 *
 * Pure functions — unit-testable byte math, no I/O.
 */
import { SAMPLE_RATE } from "./devices.ts";

/** Render a sine burst as s16le mono PCM with fade-in/out to avoid clicks. */
export function tone(freqHz: number, durationMs: number, volume: number): Buffer {
	const n = Math.max(1, Math.round((SAMPLE_RATE * durationMs) / 1000));
	const fade = Math.min(Math.floor(n / 4), Math.round(SAMPLE_RATE * 0.008)); // ≤8 ms
	const amp = Math.max(0, Math.min(1, volume)) * 0x7fff;
	const buf = Buffer.alloc(n * 2);
	for (let i = 0; i < n; i++) {
		let env = 1;
		if (i < fade) env = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
		else if (i >= n - fade) env = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fade);
		const s = Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE) * amp * env;
		buf.writeInt16LE(Math.round(s), i * 2);
	}
	return buf;
}

/** Silence spacer. */
export function rest(durationMs: number): Buffer {
	return Buffer.alloc(Math.max(0, Math.round((SAMPLE_RATE * durationMs) / 1000)) * 2);
}

export type EarconName = "ready" | "commit" | "off" | "error";

/**
 * The cue vocabulary. Kept minimal and quiet by design:
 * - ready  — rising perfect fourth (E5→A5): "listening".
 * - commit — one short A5 tick: "turn captured, thinking".
 * - off    — falling fourth (A4→E4): "session ended".
 * - error  — two low blips (A3×2): "something failed".
 */
export function renderEarcon(name: EarconName, volume: number): Buffer {
	switch (name) {
		case "ready":
			return Buffer.concat([tone(659.25, 70, volume), tone(880, 90, volume)]);
		case "commit":
			return tone(880, 60, volume);
		case "off":
			return Buffer.concat([tone(440, 70, volume), tone(329.63, 90, volume)]);
		case "error":
			return Buffer.concat([tone(220, 90, volume), rest(50), tone(220, 90, volume)]);
	}
}

/** Total duration of an earcon in ms (for teardown scheduling). */
export function earconDurationMs(name: EarconName): number {
	switch (name) {
		case "ready":
			return 160;
		case "commit":
			return 60;
		case "off":
			return 160;
		case "error":
			return 230;
	}
}
