/**
 * Voice extension configuration.
 *
 * omp's `Settings` is typed to a fixed key union, so an extension cannot store
 * arbitrary `voice.*` keys there. Config is therefore extension-owned: defaults
 * merged with `~/.omp/agent/voice.json` then `<cwd>/.omp/voice.json`, then
 * `OMP_VOICE_*` env overrides. The result is a mutable object the `/voice`
 * command tweaks live. The only omp Setting the extension touches is
 * `speech.enabled` (a real key), for built-in-TTS ownership — see state.ts.
 *
 * Model tier (locked decision): default `gpt-realtime-mini` (cost/latency), with
 * flagship `gpt-realtime-2.1` opt-in via config. Both verified against the live
 * OpenAI Realtime docs.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";

export const FLAGSHIP_MODEL = "gpt-realtime-2.1";
export const DEFAULT_MODEL = "gpt-realtime-mini";

export type VoiceMode = "vad" | "ptt";

export interface VoiceConfig {
	provider: "openai";
	model: string;
	voice: string;
	mode: VoiceMode;
	pttKey: string;
	autostart: boolean;
	transcriptionModel: string;
	vad: { threshold: number; prefix_padding_ms: number; silence_duration_ms: number };
	echoGuard: { holdMs: number };
	stopWords: string[];
	/** Progress narration + incremental result relay tuning. */
	progress: { minTurnMs: number; cadenceMs: number; earlyRelayChars: number };
	/** Audio state cues (ready/commit/off/error tones). */
	earcons: { enabled: boolean; volume: number };
}

export function defaultConfig(): VoiceConfig {
	return {
		provider: "openai",
		model: DEFAULT_MODEL,
		voice: "marin",
		mode: "vad",
		// ctrl+space (user-chosen default): fn-free, unbound in omp, never collides
		// with editor typing. Requires the terminal to deliver the chord — verify
		// with `/voice keytest`. Comma-separated lists are supported for per-user
		// fallbacks in voice.json (e.g. "ctrl+space,f9"); any listed binding talks.
		pttKey: "ctrl+space",
		autostart: false,
		transcriptionModel: "whisper-1",
		vad: { threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500 },
		echoGuard: { holdMs: 150 },
		stopWords: ["stop", "cancel", "abort", "never mind"],
		progress: { minTurnMs: 4000, cadenceMs: 8000, earlyRelayChars: 240 },
		earcons: { enabled: true, volume: 0.25 },
	};
}

/** Seams for testing file + env resolution without touching the real FS/env. */
export interface ConfigSources {
	files?: string[];
	readFileText?: (path: string) => string | null;
	env?: Record<string, string | undefined>;
	home?: string;
	cwd?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Clamp a finite number into [lo, hi]; return `fallback` for NaN/non-finite. */
function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
	if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
	return Math.min(hi, Math.max(lo, v));
}

/** Shallow+one-level-deep merge of a parsed JSON layer onto `cfg` (validated by field). */
function applyLayer(cfg: VoiceConfig, raw: unknown): void {
	if (!isRecord(raw)) return;
	if (typeof raw.model === "string") cfg.model = raw.model;
	if (typeof raw.voice === "string") cfg.voice = raw.voice;
	if (raw.mode === "vad" || raw.mode === "ptt") cfg.mode = raw.mode;
	if (typeof raw.pttKey === "string") cfg.pttKey = raw.pttKey;
	if (typeof raw.autostart === "boolean") cfg.autostart = raw.autostart;
	if (typeof raw.transcriptionModel === "string") cfg.transcriptionModel = raw.transcriptionModel;
	if (isRecord(raw.vad)) {
		cfg.vad.threshold = clampNum(raw.vad.threshold, 0, 1, cfg.vad.threshold);
		cfg.vad.prefix_padding_ms = clampNum(raw.vad.prefix_padding_ms, 0, 60_000, cfg.vad.prefix_padding_ms);
		cfg.vad.silence_duration_ms = clampNum(raw.vad.silence_duration_ms, 0, 60_000, cfg.vad.silence_duration_ms);
	}
	if (isRecord(raw.echoGuard)) {
		cfg.echoGuard.holdMs = clampNum(raw.echoGuard.holdMs, 0, 5_000, cfg.echoGuard.holdMs);
	}
	if (Array.isArray(raw.stopWords) && raw.stopWords.every((w) => typeof w === "string")) {
		cfg.stopWords = raw.stopWords;
	}
	if (isRecord(raw.progress)) {
		cfg.progress.minTurnMs = clampNum(raw.progress.minTurnMs, 0, 600_000, cfg.progress.minTurnMs);
		cfg.progress.cadenceMs = clampNum(raw.progress.cadenceMs, 0, 600_000, cfg.progress.cadenceMs);
		cfg.progress.earlyRelayChars = clampNum(raw.progress.earlyRelayChars, 0, 5_000, cfg.progress.earlyRelayChars);
	}
	if (isRecord(raw.earcons)) {
		if (typeof raw.earcons.enabled === "boolean") cfg.earcons.enabled = raw.earcons.enabled;
		cfg.earcons.volume = clampNum(raw.earcons.volume, 0, 1, cfg.earcons.volume);
	}
}

/** Apply `OMP_VOICE_*` string env overrides (highest precedence). */
function applyEnv(cfg: VoiceConfig, env: Record<string, string | undefined>): void {
	if (env.OMP_VOICE_MODEL) cfg.model = env.OMP_VOICE_MODEL;
	if (env.OMP_VOICE_VOICE) cfg.voice = env.OMP_VOICE_VOICE;
	if (env.OMP_VOICE_MODE === "vad" || env.OMP_VOICE_MODE === "ptt") cfg.mode = env.OMP_VOICE_MODE;
	if (env.OMP_VOICE_PTT_KEY) cfg.pttKey = env.OMP_VOICE_PTT_KEY;
	if (env.OMP_VOICE_AUTOSTART) cfg.autostart = env.OMP_VOICE_AUTOSTART === "true" || env.OMP_VOICE_AUTOSTART === "1";
}

/**
 * Resolve config: defaults ← user file ← project file ← env. File parse errors
 * are ignored (defaults win) so a malformed config never bricks `/voice`.
 */
export function loadVoiceConfig(sources: ConfigSources = {}): VoiceConfig {
	const cfg = defaultConfig();
	const home = sources.home ?? homedir();
	const cwd = sources.cwd ?? process.cwd();
	const files = sources.files ?? [`${home}/.omp/agent/voice.json`, `${cwd}/.omp/voice.json`];
	const read = sources.readFileText ?? defaultReadFileText;
	for (const file of files) {
		const text = read(file);
		if (!text) continue;
		try {
			applyLayer(cfg, JSON.parse(text));
		} catch {
			// malformed layer ignored
		}
	}
	applyEnv(cfg, sources.env ?? readProcessEnv());
	return cfg;
}

function defaultReadFileText(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null; // ENOENT / unreadable → use lower-precedence layer
	}
}

function readProcessEnv(): Record<string, string | undefined> {
	return Bun.env as unknown as Record<string, string | undefined>;
}
