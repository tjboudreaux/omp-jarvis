import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL, defaultConfig, loadVoiceConfig } from "../src/config.ts";

const fromFiles = (map: Record<string, string>, env: Record<string, string | undefined> = {}) =>
	loadVoiceConfig({ files: Object.keys(map), readFileText: (p) => map[p] ?? null, env });

describe("loadVoiceConfig", () => {
	test("returns defaults with no files or env", () => {
		expect(loadVoiceConfig({ files: [], env: {} })).toEqual(defaultConfig());
		expect(defaultConfig().model).toBe(DEFAULT_MODEL);
	});

	test("keeps ctrl+space as the default PTT binding", () => {
		expect(defaultConfig().pttKey).toBe("ctrl+space");
	});

	test("project layer overrides user layer; env overrides both", () => {
		const cfg = fromFiles(
			{
				user: JSON.stringify({ model: "A", voice: "alloy" }),
				project: JSON.stringify({ model: "B" }),
			},
			{ OMP_VOICE_MODEL: "C" },
		);
		expect(cfg.model).toBe("C"); // env wins
		expect(cfg.voice).toBe("alloy"); // from user layer, not overridden
	});

	test("malformed JSON layer is ignored (defaults survive)", () => {
		const cfg = fromFiles({ user: "{ not json ", project: JSON.stringify({ voice: "cedar" }) });
		expect(cfg.voice).toBe("cedar");
		expect(cfg.model).toBe(DEFAULT_MODEL);
	});

	test("VAD threshold clamped to [0,1]; durations non-negative", () => {
		const hi = fromFiles({ f: JSON.stringify({ vad: { threshold: 5, silence_duration_ms: -100 } }) });
		expect(hi.vad.threshold).toBe(1);
		expect(hi.vad.silence_duration_ms).toBe(0);

		const lo = fromFiles({ f: JSON.stringify({ vad: { threshold: -3 } }) });
		expect(lo.vad.threshold).toBe(0);
	});

	test("non-finite / wrong-typed numbers fall back to defaults", () => {
		const cfg = fromFiles({ f: JSON.stringify({ vad: { threshold: "loud" }, progress: { cadenceMs: null } }) });
		expect(cfg.vad.threshold).toBe(defaultConfig().vad.threshold);
		expect(cfg.progress.cadenceMs).toBe(defaultConfig().progress.cadenceMs);
	});

	test("invalid mode is rejected, valid mode accepted", () => {
		expect(fromFiles({ f: JSON.stringify({ mode: "sideways" }) }).mode).toBe("vad");
		expect(fromFiles({ f: JSON.stringify({ mode: "ptt" }) }).mode).toBe("ptt");
		expect(fromFiles({ f: "{}" }, { OMP_VOICE_MODE: "ptt" }).mode).toBe("ptt");
	});

	test("stopWords replaced only when a string array", () => {
		expect(fromFiles({ f: JSON.stringify({ stopWords: ["halt"] }) }).stopWords).toEqual(["halt"]);
		expect(fromFiles({ f: JSON.stringify({ stopWords: [1, 2] }) }).stopWords).toEqual(defaultConfig().stopWords);
	});
});
