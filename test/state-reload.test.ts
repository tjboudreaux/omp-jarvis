import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { defaultConfig } from "../src/config.ts";
import { VoiceController } from "../src/state.ts";

/**
 * `reloadConfig`'s branch on an already-active session (stop() then start())
 * without spinning up real audio/network. `isOn`/`stop`/`start` are public
 * instance methods, so overriding them as own properties shadows the
 * prototype implementation for exactly this call — a standard spy technique
 * that needs no module mocking (and thus no risk of leaking into other test
 * files' real AudioCapture/AudioPlayback/RealtimeClient behavior).
 */
describe("VoiceController.reloadConfig — active session", () => {
	test("stops before reloading config and restarts after, exactly once, in order", async () => {
		const pi = { pi: { settings: {} } } as unknown as ExtensionAPI;
		const controller = new VoiceController(pi, defaultConfig());

		const calls: string[] = [];
		Object.assign(controller, {
			isOn: () => true,
			stop: () => {
				calls.push("stop");
			},
			start: async () => {
				calls.push("start");
			},
		});

		const dir = mkdtempSync(join(tmpdir(), "voice-reload-active-test-"));
		mkdirSync(join(dir, ".omp"), { recursive: true });
		writeFileSync(join(dir, ".omp", "voice.json"), JSON.stringify({ mode: "ptt" }));
		try {
			const notes: string[] = [];
			const ctx = {
				cwd: dir,
				ui: { notify: (n: string) => notes.push(n), setWidget: () => {}, setStatus: () => {} },
			} as unknown as ExtensionCommandContext;

			await controller.reloadConfig(ctx);

			expect(calls).toEqual(["stop", "start"]);
			expect(controller.config.mode).toBe("ptt");
			expect(notes.some((n) => n.includes("reloaded"))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("does NOT stop/start an already-off session", async () => {
		const pi = { pi: { settings: {} } } as unknown as ExtensionAPI;
		const controller = new VoiceController(pi, defaultConfig());

		const calls: string[] = [];
		Object.assign(controller, {
			stop: () => calls.push("stop"),
			start: async () => calls.push("start"),
		});
		expect(controller.isOn()).toBe(false); // real (unoverridden) isOn — never started

		const dir = mkdtempSync(join(tmpdir(), "voice-reload-inactive-test-"));
		try {
			const ctx = {
				cwd: dir,
				ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
			} as unknown as ExtensionCommandContext;
			await controller.reloadConfig(ctx);
			expect(calls).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
