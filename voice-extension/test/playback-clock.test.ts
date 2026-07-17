import { beforeEach, describe, expect, test } from "bun:test";
import { PlaybackClock } from "../src/audio/playback.ts";

let t = 0;
const now = () => t;
let clock: PlaybackClock;

beforeEach(() => {
	t = 0;
	clock = new PlaybackClock(now);
});

describe("PlaybackClock", () => {
	test("queuedMs accumulates from written bytes", () => {
		clock.beginItem("a");
		clock.noteWritten(48_000); // 1000 ms
		expect(clock.queuedMs).toBe(1000);
	});

	test("playedMs is elapsed-since-first-write, capped by queued", () => {
		clock.beginItem("a");
		clock.noteWritten(48_000); // 1000 ms queued, firstWriteAt = 0
		t = 400;
		expect(clock.getPlayedMs()).toBe(400);
		t = 5000; // long past queued
		expect(clock.getPlayedMs()).toBe(1000); // capped
	});

	test("isDraining while unplayed audio remains, false once heard", () => {
		clock.beginItem("a");
		clock.noteWritten(4_800); // 100 ms
		t = 40;
		expect(clock.isDraining()).toBe(true);
		t = 150;
		expect(clock.isDraining()).toBe(false);
	});

	test("truncation point survives a subsequent flush/reset", () => {
		clock.beginItem("item_1");
		clock.noteWritten(48_000);
		t = 500;
		const mark = clock.getTruncationPoint();
		expect(mark).toEqual({ itemId: "item_1", playedMs: 500 });
		clock.reset(); // flush()
		expect(clock.getTruncationPoint()).toBeNull();
		// snapshot is a plain copy, untouched by the flush
		expect(mark).toEqual({ itemId: "item_1", playedMs: 500 });
	});

	test("item stays truncatable after response.done until fully drained", () => {
		clock.beginItem("item_2");
		clock.noteWritten(4_800); // 100 ms
		// response.done does NOT reset the clock; audio is still draining
		t = 60;
		expect(clock.isDraining()).toBe(true);
		expect(clock.getTruncationPoint()).toEqual({ itemId: "item_2", playedMs: 60 });
		// fully played now → no longer draining, but still has an item id
		t = 120;
		expect(clock.isDraining()).toBe(false);
		expect(clock.getTruncationPoint()).toEqual({ itemId: "item_2", playedMs: 100 });
	});

	test("no item → no truncation point, zero played", () => {
		expect(clock.getTruncationPoint()).toBeNull();
		expect(clock.getPlayedMs()).toBe(0);
	});
});
