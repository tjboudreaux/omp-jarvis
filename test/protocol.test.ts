import { describe, expect, test } from "bun:test";
import {
	buildAppendAudio,
	buildCreateResponse,
	buildFunctionCallOutput,
	buildSessionUpdate,
	buildSystemTextItem,
	buildTruncate,
	type RealtimeVad,
	type SessionConfig,
} from "../src/realtime/protocol.ts";

const vad: RealtimeVad = {
	type: "server_vad",
	threshold: 0.5,
	prefix_padding_ms: 300,
	silence_duration_ms: 500,
	create_response: true,
	interrupt_response: false,
};

const cfg: SessionConfig = {
	model: "gpt-realtime-mini",
	voice: "marin",
	instructions: "be brief",
	transcriptionModel: "whisper-1",
	turnDetection: vad,
	tools: [{ type: "function", name: "t", description: "d", parameters: { type: "object", properties: {} } }],
};

describe("buildSessionUpdate (GA shape)", () => {
	test("full GA session.update object", () => {
		expect(buildSessionUpdate(cfg)).toEqual({
			type: "session.update",
			session: {
				type: "realtime",
				model: "gpt-realtime-mini",
				output_modalities: ["audio"],
				instructions: "be brief",
				tools: cfg.tools,
				tool_choice: "auto",
				audio: {
					input: {
						format: { type: "audio/pcm", rate: 24000 },
						transcription: { model: "whisper-1" },
						turn_detection: vad,
					},
					output: {
						format: { type: "audio/pcm", rate: 24000 },
						voice: "marin",
					},
				},
			},
		});
	});

	test("PTT mode passes turn_detection: null", () => {
		expect(buildSessionUpdate({ ...cfg, turnDetection: null })).toMatchObject({
			session: { audio: { input: { turn_detection: null } } },
		});
	});
});

describe("frame builders", () => {
	test("append audio", () => {
		expect(buildAppendAudio("QUJD")).toEqual({ type: "input_audio_buffer.append", audio: "QUJD" });
	});

	test("truncate rounds and clamps audio_end_ms", () => {
		expect(buildTruncate("i", 123.6)).toEqual({
			type: "conversation.item.truncate",
			item_id: "i",
			content_index: 0,
			audio_end_ms: 124,
		});
		expect(buildTruncate("i", -10)).toEqual({
			type: "conversation.item.truncate",
			item_id: "i",
			content_index: 0,
			audio_end_ms: 0,
		});
	});

	test("create response with and without instructions", () => {
		expect(buildCreateResponse()).toEqual({ type: "response.create" });
		expect(buildCreateResponse("say hi")).toEqual({ type: "response.create", response: { instructions: "say hi" } });
	});

	test("function_call_output item", () => {
		expect(buildFunctionCallOutput("call_1", "done")).toEqual({
			type: "conversation.item.create",
			item: { type: "function_call_output", call_id: "call_1", output: "done" },
		});
	});

	test("system text item is a system message with input_text", () => {
		expect(buildSystemTextItem("progress: reading auth.ts")).toEqual({
			type: "conversation.item.create",
			item: { type: "message", role: "system", content: [{ type: "input_text", text: "progress: reading auth.ts" }] },
		});
	});
});
