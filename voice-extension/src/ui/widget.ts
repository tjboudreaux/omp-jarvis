/**
 * Pure renderers for the voice TUI surface. The controller passes a snapshot;
 * these return the compact status badge (setStatus) and the widget lines
 * (setWidget). Kept pure so formatting is unit-testable without a live TUI.
 *
 * Design record (terminal surface — no CSS/color/responsive-px apply):
 * - Transport glyphs are a coherent progression: ○ off · ◌ connecting ·
 *   ● listening · ▶ speaking. PTT splits `listening` by capture state:
 *   ◇ push-to-talk (idle, mic muted) vs ◉ recording (key held). ⚙ marks the
 *   coding overlay and is APPENDED, never substituted, so the transport state
 *   is always truthful (e.g. "● listening · ⚙ coding").
 * - Ownership (no cross-surface duplication): the always-visible badge owns
 *   state/model/mode; the panel owns only the deltas the badge can't carry —
 *   the coding progress line and live transcripts — and is empty (widget
 *   cleared) when there is nothing extra to show.
 * - Restraint: single " · " separators; transcripts AND the tool phrase are
 *   width-capped in DISPLAY columns via pi-tui's `truncateToWidth` — omp's own
 *   renderer engine (Bun.stringWidth / UAX#11), correct for CJK, emoji, flags,
 *   keycaps, and ANSI; no filler copy.
 */

import { Ellipsis, truncateToWidth } from "@oh-my-pi/pi-tui";

/**
 * Transport states, in conversational order. `listening` means the mic is open
 * and hearing SILENCE (waiting for you); `hearing` means server VAD detected
 * your voice and the turn is being captured; `thinking` means your turn is
 * committed and the reply is being generated.
 */
export type VoiceUiState = "off" | "connecting" | "listening" | "hearing" | "thinking" | "speaking";

export interface VoiceView {
	state: VoiceUiState;
	model: string;
	mode: "vad" | "ptt";
	delegating: boolean;
	/** Whether the mic is actively capturing (always true for VAD listening; PTT: key held). */
	capturing?: boolean;
	/** omp is in plan mode: delegated work drafts plans needing terminal approval. */
	planMode?: boolean;
	userTranscript?: string;
	assistantTranscript?: string;
	toolPhrase?: string;
	elapsedMs?: number;
}

interface Signifier {
	glyph: string;
	text: string;
}

const TRANSPORT: Record<VoiceUiState, Signifier> = {
	off: { glyph: "○", text: "off" },
	connecting: { glyph: "◌", text: "connecting" },
	listening: { glyph: "●", text: "listening" },
	hearing: { glyph: "◉", text: "hearing you" },
	thinking: { glyph: "◆", text: "thinking" },
	speaking: { glyph: "▶", text: "speaking" },
};

/** The primary state signifier, honest about PTT capture vs idle. */
function primary(v: VoiceView): Signifier {
	if (v.state === "listening" && v.mode === "ptt") {
		return v.capturing ? { glyph: "◉", text: "recording" } : { glyph: "◇", text: "push-to-talk" };
	}
	return TRANSPORT[v.state];
}

/**
 * Truncate to `maxCols` DISPLAY columns using pi-tui's width engine (the same
 * `Bun.stringWidth`/UAX#11 path omp's renderer uses), so grapheme clusters —
 * incl. flags, keycaps, ZWJ sequences, CJK — are measured and cut correctly.
 * Whitespace (incl. newlines) is collapsed first. Returns "" for blank input.
 */
function truncate(s: string, maxCols = 60): string {
	const collapsed = s.replace(/\s+/g, " ").trim();
	if (!collapsed) return "";
	return truncateToWidth(collapsed, maxCols, Ellipsis.Unicode);
}

function fmtElapsed(ms: number): string {
	const sec = Math.floor(ms / 1000);
	if (sec < 60) return `${sec}s`;
	return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}

/**
 * One-line status badge (owns state/model/mode). Coding is appended, not
 * substituted: `● listening · ⚙ coding · gpt-realtime-mini · vad`.
 */
export function statusBadge(v: VoiceView): string {
	const p = primary(v);
	const coding = v.delegating ? " · ⚙ coding" : "";
	const plan = v.planMode ? " · plan" : "";
	return `${p.glyph} ${p.text}${coding} · ${v.model} · ${v.mode}${plan}`;
}

/**
 * Widget lines: ONLY the deltas the badge can't carry — coding progress and
 * live transcripts. No state/model/mode header (the badge owns that). Returns
 * [] when there is nothing extra to show, so the controller clears the widget.
 */
export function renderVoicePanel(v: VoiceView): string[] {
	const lines: string[] = [];
	if (v.delegating) {
		const phrase = truncate(v.toolPhrase ?? "", 48);
		const el = v.elapsedMs !== undefined ? ` (${fmtElapsed(v.elapsedMs)})` : "";
		lines.push(phrase ? `⚙ coding: ${phrase}${el}` : `⚙ coding${el}`);
	}
	const you = truncate(v.userTranscript ?? "");
	if (you) lines.push(`you: ${you}`);
	const omp = truncate(v.assistantTranscript ?? "");
	if (omp) lines.push(`omp: ${omp}`);
	return lines;
}
