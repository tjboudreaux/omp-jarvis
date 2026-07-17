import { describe, expect, test } from "bun:test";

/**
 * Exercises omp's REAL extension loader (`loadExtensions`) against our real
 * `src/extension.ts` — not a mocked ExtensionAPI. This is the only test that
 * proves the manifest, factory signature, and registration calls actually
 * satisfy the installed `@oh-my-pi/pi-coding-agent` package, not just our own
 * assumptions about its shape.
 */
describe("real omp extension loader", () => {
	test("loadExtensions() loads src/extension.ts with zero errors and registers /voice", async () => {
		const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
		const omp = await import("@oh-my-pi/pi-coding-agent");
		const result = await omp.loadExtensions([`${repoRoot}/src/extension.ts`], repoRoot);

		expect(result.errors ?? []).toEqual([]);
		expect(result.extensions?.length).toBe(1);

		const ext = result.extensions?.[0];
		expect(ext?.label ?? ext?.name).toBe("Voice");
		const commandNames = ext?.commands ? [...(ext.commands.keys?.() ?? [])] : [];
		expect(commandNames).toContain("voice");
	});
});
