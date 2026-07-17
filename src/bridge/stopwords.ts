/** Stop-word detection for the barge-in fast path (abort the coding turn by voice). */

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True if `text` contains any stop word/phrase as a whole word. Case-insensitive.
 * Whole-word matching avoids firing on substrings ("stopwatch" ≠ "stop").
 */
export function matchesStopWord(text: string, stopWords: string[]): boolean {
	const norm = text.toLowerCase().trim();
	if (!norm) return false;
	return stopWords.some((w) => {
		const ww = w.toLowerCase().trim();
		if (!ww) return false;
		return norm === ww || new RegExp(`\\b${escapeRegex(ww)}\\b`).test(norm);
	});
}
