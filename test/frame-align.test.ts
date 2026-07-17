import { describe, expect, test } from "bun:test";
import { alignEvenFrame } from "../src/audio/capture.ts";

describe("alignEvenFrame", () => {
	test("even chunk, no carry → whole frame, no carry", () => {
		const { frame, carry } = alignEvenFrame(null, Buffer.from([1, 2, 3, 4]));
		expect([...frame]).toEqual([1, 2, 3, 4]);
		expect(carry).toBeNull();
	});

	test("odd chunk → drops trailing byte into carry", () => {
		const { frame, carry } = alignEvenFrame(null, Buffer.from([1, 2, 3]));
		expect([...frame]).toEqual([1, 2]);
		expect(carry && [...carry]).toEqual([3]);
	});

	test("carry is prepended to the next chunk", () => {
		const { frame, carry } = alignEvenFrame(Buffer.from([9]), Buffer.from([1, 2, 3]));
		expect([...frame]).toEqual([9, 1, 2, 3]);
		expect(carry).toBeNull();
	});

	test("carry + even chunk → new trailing carry", () => {
		const { frame, carry } = alignEvenFrame(Buffer.from([9]), Buffer.from([1, 2]));
		expect([...frame]).toEqual([9, 1]);
		expect(carry && [...carry]).toEqual([2]);
	});

	test("empty carry treated as none", () => {
		const { frame, carry } = alignEvenFrame(Buffer.alloc(0), Buffer.from([1, 2]));
		expect([...frame]).toEqual([1, 2]);
		expect(carry).toBeNull();
	});
});
