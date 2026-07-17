import { describe, expect, test } from "bun:test";
import { earconDurationMs, renderEarcon, rest, tone } from "../src/audio/earcons.ts";

const SAMPLE_RATE = 24_000;

describe("tone", () => {
	test("duration maps to sample count (s16le = 2 bytes/sample)", () => {
		expect(tone(440, 100, 0.5).length).toBe(Math.round(SAMPLE_RATE * 0.1) * 2);
	});

	test("amplitude bounded by volume", () => {
		const buf = tone(440, 50, 0.25);
		let max = 0;
		for (let i = 0; i < buf.length; i += 2) max = Math.max(max, Math.abs(buf.readInt16LE(i)));
		expect(max).toBeLessThanOrEqual(0.25 * 0x7fff + 1);
		expect(max).toBeGreaterThan(0.2 * 0x7fff); // actually audible
	});

	test("fade-in: first sample is silent-ish (no click)", () => {
		const buf = tone(440, 50, 1);
		expect(Math.abs(buf.readInt16LE(0))).toBeLessThan(100);
		expect(Math.abs(buf.readInt16LE(buf.length - 2))).toBeLessThan(100);
	});

	test("zero volume is silence", () => {
		const buf = tone(440, 20, 0);
		for (let i = 0; i < buf.length; i += 2) expect(buf.readInt16LE(i)).toBe(0);
	});
});

describe("earcons", () => {
	test("each earcon renders non-empty PCM matching its stated duration", () => {
		for (const name of ["ready", "commit", "off", "error"] as const) {
			const buf = renderEarcon(name, 0.3);
			expect(buf.length).toBeGreaterThan(0);
			expect(buf.length % 2).toBe(0);
			const ms = (buf.length / 2 / SAMPLE_RATE) * 1000;
			expect(Math.abs(ms - earconDurationMs(name))).toBeLessThan(2);
		}
	});

	test("rest is pure silence", () => {
		const buf = rest(50);
		expect(buf.length).toBe(Math.round(SAMPLE_RATE * 0.05) * 2);
		expect(buf.every((b) => b === 0)).toBe(true);
	});
});
