/**
 * omp Voice — conversational speech-to-speech extension entry point.
 *
 * Registers `/voice` and wires the session event stream into the VoiceController:
 * the realtime model hosts the conversation and delegates real engineering to
 * omp's coding agent, narrating progress and relaying results by voice.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { FLAGSHIP_MODEL, loadVoiceConfig } from "./config.ts";
import { VoiceController } from "./state.ts";

const SUBCOMMANDS = ["on", "off", "status", "mode", "voice", "model", "keytest", "reload", "help"];

const HELP = [
	"omp Voice — talk to the coding agent",
	"",
	"  /voice on              Start the voice session",
	"  /voice off             Stop it",
	"  /voice status          Show current state",
	"  /voice mode vad|ptt    Always-listening (headphones) or push-to-talk",
	"  /voice voice <name>    Set the spoken voice (e.g. marin, cedar)",
	"  /voice model <id>      Set the realtime model (default cost tier;",
	`                         flagship: ${FLAGSHIP_MODEL})`,
	"  /voice keytest         Show what your keyboard sends for 10s (PTT debug)",
	"  /voice reload          Re-read voice.json / env and apply live",
	"  /voice help            This help",
	"",
	"Config: ~/.omp/agent/voice.json or <cwd>/.omp/voice.json; OMP_VOICE_* env.",
	"Needs OPENAI_API_KEY (or OpenAI login) and ffmpeg or SoX on PATH.",
].join("\n");

export default function voiceExtension(pi: ExtensionAPI): void {
	pi.setLabel("Voice");
	let controller: VoiceController | undefined;

	const ensure = (cwd: string): VoiceController => {
		if (!controller) controller = new VoiceController(pi, loadVoiceConfig({ cwd }));
		return controller;
	};

	pi.on("session_start", async (_event, ctx) => {
		const c = ensure(ctx.cwd);
		c.setCtx(ctx);
		if (c.config.autostart) await c.start(ctx);
	});

	pi.on("session_shutdown", () => {
		controller?.stop();
	});

	// Feed the delegated coding turn's stream into the bridge/narrator.
	pi.on("turn_start", (_e, ctx) => {
		controller?.setCtx(ctx);
		controller?.onTurnStart();
	});
	pi.on("message_start", (e, ctx) => {
		controller?.setCtx(ctx);
		if (e.message.role === "assistant") controller?.onAssistantMessageStart();
	});
	pi.on("message_update", (e, ctx) => {
		controller?.setCtx(ctx);
		const ame = e.assistantMessageEvent;
		if (ame.type === "text_delta") controller?.onAssistantTextDelta(ame.delta);
	});
	pi.on("tool_execution_start", (e, ctx) => {
		controller?.setCtx(ctx);
		controller?.onToolExecStart(e.toolName, e.args, e.intent, e.toolCallId);
	});
	pi.on("tool_execution_end", (e, ctx) => {
		controller?.setCtx(ctx);
		controller?.onToolExecEnd(e.toolCallId, e.isError);
	});
	pi.on("tool_approval_requested", (e, ctx) => {
		controller?.setCtx(ctx);
		controller?.onToolApprovalRequested(e.toolName, e.reason);
	});
	pi.on("agent_end", (_e, ctx) => {
		controller?.setCtx(ctx);
		controller?.onAgentEnd();
	});

	pi.registerCommand("voice", {
		description: "Conversational speech-to-speech with the coding agent",
		getArgumentCompletions: (prefix) => {
			const list = prefix ? SUBCOMMANDS.filter((s) => s.startsWith(prefix)) : SUBCOMMANDS;
			return list.map((s) => ({ label: s, value: s }));
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0] ?? "help";
			const c = ensure(ctx.cwd);
			c.setCtx(ctx);

			switch (sub) {
				case "on":
					await c.start(ctx);
					return;
				case "off":
					c.stop();
					ctx.ui.notify("Voice off.", "info");
					return;
				case "status":
					ctx.ui.notify(c.status(), "info");
					return;
				case "keytest":
					c.keyTest(ctx);
					return;
				case "reload":
					await c.reloadConfig(ctx);
					return;
				case "mode": {
					const mode = parts[1];
					if (mode !== "vad" && mode !== "ptt") {
						ctx.ui.notify("Usage: /voice mode vad|ptt", "error");
						return;
					}
					await c.setMode(ctx, mode);
					return;
				}
				case "voice": {
					const name = parts[1];
					if (!name) {
						ctx.ui.notify("Usage: /voice voice <name> (e.g. marin, cedar)", "error");
						return;
					}
					await c.setVoice(ctx, name);
					return;
				}
				case "model": {
					const id = parts[1];
					if (!id) {
						ctx.ui.notify("Usage: /voice model <id>", "error");
						return;
					}
					await c.setModel(ctx, id);
					return;
				}
				default:
					ctx.ui.notify(HELP, "info");
					return;
			}
		},
	});
}
