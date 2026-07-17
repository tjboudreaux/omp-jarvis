import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import voiceExtension from "../src/extension.ts";

interface RegisteredCommand {
	description?: string;
	getArgumentCompletions?: (prefix: string) => Array<{ label: string; value: string }> | null;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

function mockApi() {
	const events = new Set<string>();
	const commands = new Map<string, RegisteredCommand>();
	let label = "";
	// Minimal mock: only the ExtensionAPI surface the factory touches is
	// implemented; cast is confined to this test harness, never shipped.
	const api = {
		setLabel: (l: string) => {
			label = l;
		},
		on: (event: string, _handler: unknown) => {
			events.add(event);
		},
		registerCommand: (name: string, opts: RegisteredCommand) => {
			commands.set(name, opts);
		},
		logger: { warn: () => {} },
		sendUserMessage: () => {},
		pi: { settings: {} },
	} as unknown as ExtensionAPI;
	return { api, events, commands, getLabel: () => label };
}

function mockCtx() {
	const notes: string[] = [];
	// Minimal command context; the handlers under test (help/status/usage) only
	// need cwd + ui.notify.
	const ctx = {
		cwd: "/tmp/voice-test",
		ui: {
			notify: (m: string) => notes.push(m),
			setWidget: () => {},
			setStatus: () => {},
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, notes };
}

describe("voiceExtension factory", () => {
	test("registers /voice and subscribes to the delegation event stream", () => {
		const m = mockApi();
		voiceExtension(m.api);
		expect(m.getLabel()).toBe("Voice");
		expect(m.commands.has("voice")).toBe(true);
		for (const ev of [
			"session_start",
			"session_shutdown",
			"turn_start",
			"message_start",
			"message_update",
			"tool_execution_start",
			"tool_approval_requested",
			"agent_end",
		]) {
			expect(m.events.has(ev)).toBe(true);
		}
	});

	test("argument completions filter subcommands", () => {
		const m = mockApi();
		voiceExtension(m.api);
		const cmd = m.commands.get("voice");
		const all = cmd?.getArgumentCompletions?.("") ?? [];
		expect(all.map((a) => a.value)).toContain("on");
		const mo = cmd?.getArgumentCompletions?.("mo") ?? [];
		expect(mo.map((a) => a.value)).toEqual(["mode", "model"]);
	});

	test("/voice help and status dispatch without touching audio/network", async () => {
		const m = mockApi();
		voiceExtension(m.api);
		const cmd = m.commands.get("voice");

		const help = mockCtx();
		await cmd?.handler("help", help.ctx);
		expect(help.notes.some((n) => n.includes("omp Voice"))).toBe(true);

		const status = mockCtx();
		await cmd?.handler("status", status.ctx);
		expect(status.notes.some((n) => n.includes("off"))).toBe(true);

		const bad = mockCtx();
		await cmd?.handler("mode sideways", bad.ctx);
		expect(bad.notes.some((n) => n.includes("Usage: /voice mode"))).toBe(true);
	});
});
