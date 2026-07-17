import { describe, expect, test } from "bun:test";
import { renderVoicePanel, statusBadge, type VoiceView } from "../src/ui/widget.ts";

const base: VoiceView = { state: "listening", model: "gpt-realtime-mini", mode: "vad", delegating: false };

describe("statusBadge — owns state/model/mode", () => {
	test("transport states", () => {
		expect(statusBadge(base)).toBe("● listening · gpt-realtime-mini · vad");
		expect(statusBadge({ ...base, state: "speaking" })).toBe("▶ speaking · gpt-realtime-mini · vad");
		expect(statusBadge({ ...base, state: "connecting" })).toBe("◌ connecting · gpt-realtime-mini · vad");
		expect(statusBadge({ ...base, state: "off" })).toBe("○ off · gpt-realtime-mini · vad");
	});

	test("PTT honesty: idle push-to-talk vs recording (not a false 'listening')", () => {
		expect(statusBadge({ ...base, mode: "ptt", capturing: false })).toBe("◇ push-to-talk · gpt-realtime-mini · ptt");
		expect(statusBadge({ ...base, mode: "ptt", capturing: true })).toBe("◉ recording · gpt-realtime-mini · ptt");
		// assistant speaking still reads as speaking even in PTT mode
		expect(statusBadge({ ...base, mode: "ptt", state: "speaking" })).toBe("▶ speaking · gpt-realtime-mini · ptt");
	});
	test("hearing/thinking distinguish captured speech and generation from idle", () => {
		expect(statusBadge({ ...base, state: "hearing" })).toBe("◉ hearing you · gpt-realtime-mini · vad");
		expect(statusBadge({ ...base, state: "thinking" })).toBe("◆ thinking · gpt-realtime-mini · vad");
		// PTT thinking after release renders the same (no VAD in ptt mode)
		expect(statusBadge({ ...base, mode: "ptt", state: "thinking" })).toBe("◆ thinking · gpt-realtime-mini · ptt");
	});

	test("plan mode chip appended after mode", () => {
		expect(statusBadge({ ...base, planMode: true })).toBe("● listening · gpt-realtime-mini · vad · plan");
		expect(statusBadge({ ...base, delegating: true, planMode: true })).toBe(
			"● listening · ⚙ coding · gpt-realtime-mini · vad · plan",
		);
	});
	test("coding is APPENDED, transport state preserved (never substituted)", () => {
		expect(statusBadge({ ...base, delegating: true })).toBe("● listening · ⚙ coding · gpt-realtime-mini · vad");
		expect(statusBadge({ ...base, state: "speaking", delegating: true })).toBe(
			"▶ speaking · ⚙ coding · gpt-realtime-mini · vad",
		);
	});
});

describe("renderVoicePanel — deltas only, no redundant header", () => {
	test("nothing extra to show → empty (controller clears the widget)", () => {
		expect(renderVoicePanel(base)).toEqual([]);
	});

	test("transcripts only, no state/model/mode header", () => {
		const lines = renderVoicePanel({ ...base, userTranscript: "add a docstring", assistantTranscript: "On it." });
		expect(lines).toEqual(["you: add a docstring", "omp: On it."]);
		expect(lines.some((l) => l.includes("listening") || l.includes(base.model))).toBe(false);
	});

	test("delegating: coding line first, appears exactly once, with tool + elapsed", () => {
		const lines = renderVoicePanel({
			...base,
			delegating: true,
			toolPhrase: "Reading auth.ts",
			elapsedMs: 65_000,
			userTranscript: "add a docstring",
		});
		expect(lines[0]).toBe("⚙ coding: Reading auth.ts (1m05s)");
		expect(lines.filter((l) => l.includes("coding")).length).toBe(1);
		expect(lines).toContain("you: add a docstring");
	});

	test("empty tool phrase → bare '⚙ coding' (no 'working' filler)", () => {
		expect(renderVoicePanel({ ...base, delegating: true, toolPhrase: "   " })).toEqual(["⚙ coding"]);
		expect(renderVoicePanel({ ...base, delegating: true, elapsedMs: 3000 })).toEqual(["⚙ coding (3s)"]);
	});

	test("long tool phrase is width-capped like transcripts", () => {
		const lines = renderVoicePanel({ ...base, delegating: true, toolPhrase: "Reading ".repeat(30) });
		expect(lines[0].length).toBeLessThan(60);
		expect(lines[0]).toContain("…");
	});
});

describe("truncation — grapheme-safe, display-width aware", () => {
	test("whitespace-only transcript is omitted", () => {
		expect(renderVoicePanel({ ...base, userTranscript: "   \n  " })).toEqual([]);
	});

	test("long ASCII transcript ellipsized within budget", () => {
		const lines = renderVoicePanel({ ...base, assistantTranscript: "x".repeat(200) });
		const omp = lines.find((l) => l.startsWith("omp:")) ?? "";
		expect(omp.length).toBeLessThan(70);
		expect(omp).toContain("…");
	});

	test("ZWJ / surrogate emoji are never split", () => {
		const family = "👨‍👩‍👧‍👦".repeat(40); // ZWJ clusters, ~80 display cols → must truncate
		const lines = renderVoicePanel({ ...base, assistantTranscript: family });
		const omp = lines.find((l) => l.startsWith("omp:")) ?? "";
		// the body is whole ZWJ clusters + an ellipsis — no lone surrogate fragment
		const body = omp.replace("omp: ", "").replace("…", "");
		expect(Array.from(graphemesOf(body)).every((g) => g === "👨‍👩‍👧‍👦")).toBe(true);
		expect(omp).toContain("…");
	});

	test("flags and keycap emoji count as 2 cells (pi-tui width engine)", () => {
		const flags = renderVoicePanel({ ...base, userTranscript: "🇺🇸".repeat(40) }).find((l) => l.startsWith("you:")) ?? "";
		expect(flags).toContain("…");
		const flagBody = Array.from(graphemesOf(flags.replace("you: ", "").replace("…", "")));
		expect(flagBody.length).toBeLessThanOrEqual(30); // 2 cells each within ~60 cols
		expect(flagBody.every((g) => g === "🇺🇸")).toBe(true);

		const keycaps = renderVoicePanel({ ...base, userTranscript: "1️⃣".repeat(40) }).find((l) => l.startsWith("you:")) ?? "";
		expect(keycaps).toContain("…");
	});

	test("CJK counts as 2 display columns", () => {
		const lines = renderVoicePanel({ ...base, userTranscript: "測試".repeat(60) });
		const you = lines.find((l) => l.startsWith("you:")) ?? "";
		const body = Array.from(graphemesOf(you.replace("you: ", "").replace("…", "")));
		expect(body.length).toBeLessThanOrEqual(30); // ~60 cols / 2 per char
		expect(you).toContain("…");
	});
});

function graphemesOf(s: string): string[] {
	return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].map((x) => x.segment);
}
