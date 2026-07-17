import { describe, expect, test } from "bun:test";
import { AudioPlayback, PLAYBACK_PRIME_BYTES } from "../src/audio/playback.ts";
import type { PlaybackProc, PlaybackSpawn } from "../src/audio/spawn.ts";

const lookup = { platform: "linux" as const, which: (b: string) => `/usr/bin/${b}` };

interface FakePlayer {
	cmd: string;
	writes: number[][];
	killed: boolean;
	die(): void;
	proc: PlaybackProc;
}

function factory(opts: { throwOnSpawn?: (cmd: string, count: number) => boolean } = {}) {
	const players: FakePlayer[] = [];
	let spawnCount = 0;
	const spawn: PlaybackSpawn = (cmd): PlaybackProc => {
		spawnCount += 1;
		if (opts.throwOnSpawn?.(cmd, spawnCount)) throw new Error("spawn failed");
		let exit!: () => void;
		const exited = new Promise<void>((res) => {
			exit = res;
		});
		const fp: FakePlayer = {
			cmd,
			writes: [],
			killed: false,
			die: exit,
			proc: {
				stdin: {
					write: (c: Uint8Array) => {
						fp.writes.push([...c]);
						return c.length;
					},
					flush: () => 0,
				},
				kill: () => {
					fp.killed = true;
				},
				exited,
				stderrTail: () => "boom: device lost",
			},
		};
		players.push(fp);
		return fp.proc;
	};
	return { spawn, players, spawnCount: () => spawnCount };
}

const settle = () => new Promise<void>((res) => setTimeout(res, 0)); // flush proc.exited chain — 0ms macrotask, not a tuned delay
/** Writes minus the spawn-time silence prime. */
const audible = (w: number[][]) => w.filter((c) => !(c.length === PLAYBACK_PRIME_BYTES && c.every((b) => b === 0)));

describe("AudioPlayback backend failure", () => {
	test("dead-on-spawn advances to the next candidate", () => {
		// linux candidate order: ffmpeg(pulse), ffmpeg(alsa), paplay, aplay
		const f = factory({ throwOnSpawn: (_cmd, count) => count === 1 });
		const pb = new AudioPlayback(lookup, () => 0, f.spawn);
		expect(pb.start()).toBe(true); // first throws, second succeeds
		pb.write(Buffer.from([1, 2]));
		expect(audible(f.players[0].writes)).toEqual([[1, 2]]); // players[0] is the SECOND spawn attempt (first threw)
		expect(f.spawnCount()).toBe(2);
	});

	test("unexpected exit falls back to a new backend and reports trouble with stderr", async () => {
		const f = factory();
		const pb = new AudioPlayback(lookup, () => 0, f.spawn);
		const troubles: string[] = [];
		pb.onBackendTrouble = (m) => troubles.push(m);
		pb.start();

		f.players[0].die(); // backend dies out from under us
		await settle();

		expect(troubles.length).toBe(1);
		expect(troubles[0]).toContain("boom: device lost");
		expect(f.players.length).toBe(2); // respawned
		pb.write(Buffer.from([9, 9]));
		expect(audible(f.players[1].writes)).toEqual([[9, 9]]); // writes reach the replacement
	});

	test("expected kill (flush/stop) does NOT report trouble", async () => {
		const f = factory();
		const pb = new AudioPlayback(lookup, () => 0, f.spawn);
		const troubles: string[] = [];
		pb.onBackendTrouble = (m) => troubles.push(m);
		pb.start();

		pb.flush(); // kills + respawns intentionally
		f.players[0].die(); // the killed proc's exit resolves afterwards
		await settle();
		expect(troubles).toEqual([]);

		pb.stop();
		f.players[1].die();
		await settle();
		expect(troubles).toEqual([]);
	});

	test("repeated deaths give up with a final trouble message instead of respawn-looping", async () => {
		const f = factory();
		const pb = new AudioPlayback(lookup, () => 0, f.spawn);
		const troubles: string[] = [];
		pb.onBackendTrouble = (m) => troubles.push(m);
		pb.start();

		for (let i = 0; i < 3; i++) {
			f.players[f.players.length - 1].die();
			await settle();
		}
		expect(troubles.at(-1)).toContain("giving up");
		// 3rd death hit the cap: no further respawn beyond the first two replacements
		expect(f.players.length).toBe(3);
	});

	test("no candidates at all reports trouble", () => {
		const pb = new AudioPlayback({ platform: "linux", which: () => null }, () => 0, factory().spawn);
		const troubles: string[] = [];
		pb.onBackendTrouble = (m) => troubles.push(m);
		expect(pb.start()).toBe(false);
		expect(troubles[0]).toContain("No working audio playback backend");
	});
});
