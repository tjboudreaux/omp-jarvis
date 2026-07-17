import { describe, expect, test } from "bun:test";
import { isKeyRelease, isKittyProtocolActive, matchesKey, setKittyProtocolActive } from "@oh-my-pi/pi-tui";
import { type KeyOps, PushToTalk } from "../src/ptt.ts";

// Fake key predicates: "KEY*" strings match our key; "*REL*" are release events.
function ops(kitty: boolean): KeyOps {
	return {
		isKitty: () => kitty,
		matches: (d) => d.startsWith("KEY"),
		isRelease: (d) => d.includes("REL"),
	};
}

function spy() {
	const events: string[] = [];
	return { events, hooks: { onPressStart: () => events.push("start"), onPressEnd: () => events.push("end") } };
}

describe("PushToTalk — Kitty hold-to-talk", () => {
	test("press starts, repeat is idempotent, release ends", () => {
		const s = spy();
		const ptt = new PushToTalk("space", s.hooks, ops(true));
		expect(ptt.handle("KEYDOWN")).toEqual({ consume: true });
		expect(ptt.handle("KEYDOWN")).toEqual({ consume: true }); // key-repeat, still held
		expect(ptt.handle("KEYREL")).toEqual({ consume: true });
		expect(s.events).toEqual(["start", "end"]);
		expect(ptt.isActive()).toBe(false);
	});

	test("non-matching keys pass through untouched", () => {
		const s = spy();
		const ptt = new PushToTalk("space", s.hooks, ops(true));
		expect(ptt.handle("XYZ")).toBeUndefined();
		expect(s.events).toEqual([]);
	});
});

describe("PushToTalk — non-Kitty toggle", () => {
	test("each key-down toggles start/end; releases ignored", () => {
		const s = spy();
		const ptt = new PushToTalk("space", s.hooks, ops(false));
		expect(ptt.handle("KEYDOWN")).toEqual({ consume: true });
		expect(ptt.isActive()).toBe(true);
		expect(ptt.handle("KEYREL")).toEqual({ consume: true }); // release consumed but no toggle
		expect(ptt.isActive()).toBe(true);
		expect(ptt.handle("KEYDOWN")).toEqual({ consume: true });
		expect(ptt.isActive()).toBe(false);
		expect(s.events).toEqual(["start", "end"]);
	});
});

describe("PushToTalk — multiple bindings", () => {
	test("any of the configured keys talks (f9 OR ctrl+space)", () => {
		const events: string[] = [];
		const ops: KeyOps = {
			isKitty: () => false,
			matches: (d, k) => d === k, // data IS the key id in this fake
			isRelease: () => false,
		};
		const ptt = new PushToTalk(["f9", "ctrl+space"] as never[], {
			onPressStart: () => events.push("start"),
			onPressEnd: () => events.push("end"),
		}, ops);
		expect(ptt.handle("f9")).toEqual({ consume: true }); // toggle on
		expect(ptt.handle("ctrl+space")).toEqual({ consume: true }); // toggle off via the OTHER binding
		expect(ptt.handle("x")).toBeUndefined(); // unrelated key passes through
		expect(events).toEqual(["start", "end"]);
	});
});

describe("PushToTalk — real pi-tui sequences (Kitty hold-to-talk)", () => {
	test("ctrl+space: real press/repeat/release byte sequences drive one full hold", () => {
		setKittyProtocolActive(true);
		try {
			const events: string[] = [];
			const ops: KeyOps = {
				isKitty: () => isKittyProtocolActive(),
				matches: (d, k) => matchesKey(d, k),
				isRelease: (d) => isKeyRelease(d),
			};
			const ptt = new PushToTalk(["ctrl+space"], {
				onPressStart: () => events.push("start"),
				onPressEnd: () => events.push("end"),
			}, ops);

			expect(ptt.handle("\x1b[32;5u")).toEqual({ consume: true }); // press
			expect(ptt.isActive()).toBe(true);
			expect(ptt.handle("\x1b[32;5:2u")).toEqual({ consume: true }); // key-repeat while held
			expect(ptt.isActive()).toBe(true);
			// THE regression: release sequences don't parse as keys, so matching the
			// raw data drops them and the hold never ends.
			expect(ptt.handle("\x1b[32;5:3u")).toEqual({ consume: true }); // release
			expect(ptt.isActive()).toBe(false);
			expect(events).toEqual(["start", "end"]);

			// unrelated key + unrelated release pass through untouched
			expect(ptt.handle("\x1b[97;5u")).toBeUndefined(); // ctrl+a press
			expect(ptt.handle("\x1b[97;5:3u")).toBeUndefined(); // ctrl+a release
		} finally {
			setKittyProtocolActive(false);
		}
	});
});
