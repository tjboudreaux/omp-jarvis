import { describe, expect, test } from "bun:test";
import { bytesToMs, captureCommandsFor, playbackCommandsFor, type Which } from "../src/audio/devices.ts";

const whichOnly = (present: string[]): Which => (b) => (present.includes(b) ? `/usr/bin/${b}` : null);
const all: Which = (b) => `/usr/bin/${b}`;
const none: Which = () => null;

const cmds = (list: { cmd: string }[]) => list.map((c) => c.cmd.split("/").pop());
const hasArg = (list: { args: string[] }[], arg: string) => list.some((c) => c.args.includes(arg));

describe("bytesToMs", () => {
	test("48 bytes = 1 ms, 48000 bytes = 1000 ms @ 24kHz s16le mono", () => {
		expect(bytesToMs(48)).toBe(1);
		expect(bytesToMs(48_000)).toBe(1000);
	});
});

describe("captureCommandsFor", () => {
	test("darwin: sox then ffmpeg avfoundation", () => {
		const list = captureCommandsFor({ platform: "darwin", which: all });
		expect(cmds(list)).toEqual(["sox", "ffmpeg"]);
		expect(hasArg(list, "avfoundation")).toBe(true);
		expect(hasArg(list, "-d")).toBe(true);
	});

	test("linux: sox, ffmpeg pulse, arecord", () => {
		const list = captureCommandsFor({ platform: "linux", which: all });
		expect(cmds(list)).toEqual(["sox", "ffmpeg", "arecord"]);
		expect(hasArg(list, "pulse")).toBe(true);
	});

	test("win32: SoX waveaudio only — no dshow, no arecord", () => {
		const list = captureCommandsFor({ platform: "win32", which: all });
		expect(cmds(list)).toEqual(["sox"]);
		expect(hasArg(list, "waveaudio")).toBe(true);
		expect(hasArg(list, "dshow")).toBe(false);
		expect(hasArg(list, "arecord")).toBe(false);
	});

	test("only ffmpeg present on linux → single ffmpeg candidate", () => {
		const list = captureCommandsFor({ platform: "linux", which: whichOnly(["ffmpeg"]) });
		expect(cmds(list)).toEqual(["ffmpeg"]);
	});

	test("no binaries → empty", () => {
		expect(captureCommandsFor({ platform: "linux", which: none })).toEqual([]);
		expect(captureCommandsFor({ platform: "win32", which: none })).toEqual([]);
	});
});

describe("playbackCommandsFor", () => {
	test("darwin: ffmpeg audiotoolbox then sox play", () => {
		const list = playbackCommandsFor({ platform: "darwin", which: all });
		expect(cmds(list)).toEqual(["ffmpeg", "play"]);
		expect(hasArg(list, "audiotoolbox")).toBe(true);
		// AudioToolbox default device is `-`, never the literal "default" (device selector).
		const at = list.find((c) => c.args.includes("audiotoolbox"));
		expect(at?.args.at(-1)).toBe("-");
		expect(at?.args).not.toContain("default");
		// Low-latency flags: without them ffmpeg buffers ~1.6s of streamed stdin
		// before opening the device (measured) — the text→speech lag bug.
		for (const flag of ["nobuffer", "low_delay", "-probesize", "-flush_packets"]) {
			expect(at?.args).toContain(flag);
		}
	});

	test("linux: ffmpeg pulse, ffmpeg alsa, paplay, aplay", () => {
		const list = playbackCommandsFor({ platform: "linux", which: all });
		expect(cmds(list)).toEqual(["ffmpeg", "ffmpeg", "paplay", "aplay"]);
		expect(hasArg(list, "pulse")).toBe(true);
		expect(hasArg(list, "alsa")).toBe(true);
	});

	test("win32: SoX waveaudio only — no ffmpeg", () => {
		const list = playbackCommandsFor({ platform: "win32", which: all });
		expect(cmds(list)).toEqual(["sox"]);
		expect(hasArg(list, "waveaudio")).toBe(true);
		expect(hasArg(list, "-d")).toBe(true);
	});

	test("all formats are s16le @ 24000", () => {
		const list = playbackCommandsFor({ platform: "linux", which: all });
		expect(hasArg(list, "s16le")).toBe(true);
		expect(hasArg(list, "24000")).toBe(true);
	});

	test("no binaries → empty (controller then fails startup with hint)", () => {
		expect(playbackCommandsFor({ platform: "win32", which: none })).toEqual([]);
		expect(playbackCommandsFor({ platform: "darwin", which: none })).toEqual([]);
	});
});
