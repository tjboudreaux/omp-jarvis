import { describe, expect, test } from "bun:test";
import { AudioCapture } from "../src/audio/capture.ts";
import { AudioPlayback, PLAYBACK_PRIME_BYTES } from "../src/audio/playback.ts";
import type { CaptureProc, CaptureSpawn, PlaybackProc, PlaybackSpawn } from "../src/audio/spawn.ts";

// A pushable ReadableStream we control from the test.
interface Pushable {
	stream: ReadableStream<Uint8Array>;
	push(bytes: number[]): void;
	killed: boolean;
}
function pushable(): Pushable {
	let ctrl: ReadableStreamDefaultController<Uint8Array>;
	const self: Pushable = {
		stream: new ReadableStream<Uint8Array>({
			start(c) {
				ctrl = c;
			},
		}),
		push: (bytes) => ctrl.enqueue(new Uint8Array(bytes)),
		killed: false,
	};
	return self;
}

// Deterministic frame sink: resolve exactly when the next frame is delivered,
// so tests await the real signal instead of a wall-clock sleep.
function collector() {
	const frames: number[][] = [];
	const waiters: Array<() => void> = [];
	return {
		frames,
		onFrame: (f: Buffer) => {
			frames.push([...f]);
			for (const w of waiters.splice(0)) w();
		},
		nextFrame: () => new Promise<void>((res) => waiters.push(res)),
	};
}

const lookup = { platform: "linux" as const, which: (b: string) => `/usr/bin/${b}` };

describe("AudioCapture lifecycle (fake spawn)", () => {
	test("start → frames flow; stop kills; restart → frames flow again", async () => {
		const streams: Pushable[] = [];
		const spawn: CaptureSpawn = (): CaptureProc => {
			const p = pushable();
			streams.push(p);
			return {
				stdout: p.stream,
				kill: () => {
					p.killed = true;
				},
			};
		};
		const c = collector();
		const cap = new AudioCapture(lookup, spawn);

		expect(cap.start(c.onFrame)).toBe(true);
		streams[0].push([1, 2, 3, 4]);
		await c.nextFrame();
		expect(c.frames).toEqual([[1, 2, 3, 4]]);

		cap.stop();
		expect(streams[0].killed).toBe(true);

		cap.start(c.onFrame);
		streams[1].push([5, 6]);
		await c.nextFrame();
		expect(c.frames).toEqual([
			[1, 2, 3, 4],
			[5, 6],
		]);
	});

	test("stale chunk from the old recorder is ignored after restart", async () => {
		const streams: Pushable[] = [];
		const spawn: CaptureSpawn = (): CaptureProc => {
			const p = pushable();
			streams.push(p);
			return { stdout: p.stream, kill: () => {} };
		};
		const c = collector();
		const cap = new AudioCapture(lookup, spawn);

		cap.start(c.onFrame);
		streams[0].push([1, 1]);
		await c.nextFrame(); // old pump is actively reading stream0

		cap.start(c.onFrame); // restart: generation bumped, stream1 active
		streams[0].push([9, 9]); // stale — old pump must break, never emit
		streams[1].push([7, 7]); // live — the only frame that can resolve nextFrame
		await c.nextFrame();

		// The old pump breaks on generation mismatch, so [9,9] is never delivered.
		expect(c.frames).toEqual([
			[1, 1],
			[7, 7],
		]);
	});
});

describe("AudioPlayback lifecycle (fake spawn)", () => {
	interface FakePlayer {
		proc: PlaybackProc;
		writes: number[][];
		killed: boolean;
	}
	function fakePlayerFactory(): { spawn: PlaybackSpawn; players: FakePlayer[] } {
		const players: FakePlayer[] = [];
		const spawn: PlaybackSpawn = (): PlaybackProc => {
			const fp: FakePlayer = {
				writes: [],
				killed: false,
				proc: {
					stdin: {
						write: (chunk: Uint8Array) => {
							fp.writes.push([...chunk]);
							return chunk.length;
						},
						flush: () => 0,
					},
					kill: () => {
						fp.killed = true;
					},
				},
			};
			players.push(fp);
			return fp.proc;
		};
		return { spawn, players };
	}

	/** Writes minus the spawn-time silence prime (device-open warm-up). */
	const audible = (writes: number[][]) =>
		writes.filter((c) => !(c.length === PLAYBACK_PRIME_BYTES && c.every((b) => b === 0)));

	test("spawn primes the device with silence, without touching the clock", () => {
		const { spawn, players } = fakePlayerFactory();
		const pb = new AudioPlayback(lookup, () => 0, spawn);
		pb.start();
		expect(players[0].writes.length).toBe(1);
		expect(players[0].writes[0].length).toBe(PLAYBACK_PRIME_BYTES);
		expect(players[0].writes[0].every((b) => b === 0)).toBe(true);
		expect(pb.getTruncationPoint()).toBeNull(); // prime bypasses the clock
		expect(pb.clock.queuedMs).toBe(0);
	});

	test("start → write reaches player; stop drops writes; restart → new player receives writes", () => {
		const { spawn, players } = fakePlayerFactory();
		const pb = new AudioPlayback(lookup, () => 0, spawn);

		expect(pb.start()).toBe(true);
		pb.write(Buffer.from([1, 2]));
		expect(audible(players[0].writes)).toEqual([[1, 2]]);

		pb.stop();
		expect(players[0].killed).toBe(true);
		pb.write(Buffer.from([3, 4])); // dropped after stop
		expect(audible(players[0].writes)).toEqual([[1, 2]]);

		pb.start();
		pb.write(Buffer.from([5, 6]));
		expect(audible(players[1].writes)).toEqual([[5, 6]]);
	});

	test("flush kills the player, resets the clock, respawns for the next item", () => {
		const { spawn, players } = fakePlayerFactory();
		const pb = new AudioPlayback(lookup, () => 0, spawn);
		pb.start();
		pb.beginItem("item_a");
		pb.write(Buffer.from(new Array(48).fill(1))); // 1 ms queued, non-zero so it's not prime-shaped
		expect(pb.getTruncationPoint()).toEqual({ itemId: "item_a", playedMs: 0 });

		pb.flush();
		expect(players[0].killed).toBe(true);
		expect(pb.getTruncationPoint()).toBeNull(); // clock reset by flush
		expect(players.length).toBe(2); // warm respawn

		pb.write(Buffer.from([7, 7]));
		expect(audible(players[1].writes)).toEqual([[7, 7]]);
	});
});
