import { describe, expect, test } from "bun:test";
import { acquireVoiceLock, type LockOps, releaseVoiceLock } from "../src/lock.ts";

function fakeOps(opts: { pid: number; file?: string | null; alive?: number[] }) {
	let file = opts.file ?? null;
	return {
		ops: {
			read: () => file,
			write: (t: string) => {
				file = t;
			},
			remove: () => {
				file = null;
			},
			isAlive: (pid: number) => (opts.alive ?? []).includes(pid),
			pid: opts.pid,
		} satisfies LockOps,
		file: () => file,
	};
}

describe("voice lock", () => {
	test("fresh acquire writes our pid", () => {
		const f = fakeOps({ pid: 100 });
		expect(acquireVoiceLock(f.ops)).toEqual({ ok: true });
		expect(f.file()).toBe("100");
	});

	test("refuses while another live session holds it", () => {
		const f = fakeOps({ pid: 100, file: "200", alive: [200] });
		expect(acquireVoiceLock(f.ops)).toEqual({ ok: false, holderPid: 200 });
		expect(f.file()).toBe("200"); // untouched
	});

	test("steals a stale lock left by a hard-killed session (dead pid)", () => {
		const f = fakeOps({ pid: 100, file: "200", alive: [] });
		expect(acquireVoiceLock(f.ops)).toEqual({ ok: true, stalePid: 200 });
		expect(f.file()).toBe("100");
	});

	test("re-acquire by the same pid is idempotent", () => {
		const f = fakeOps({ pid: 100, file: "100", alive: [100] });
		expect(acquireVoiceLock(f.ops)).toEqual({ ok: true });
		expect(f.file()).toBe("100");
	});

	test("garbage lockfile content is treated as stale", () => {
		const f = fakeOps({ pid: 100, file: "not-a-pid" });
		expect(acquireVoiceLock(f.ops)).toEqual({ ok: true });
		expect(f.file()).toBe("100");
	});

	test("release removes only our own lock", () => {
		const mine = fakeOps({ pid: 100, file: "100" });
		releaseVoiceLock(mine.ops);
		expect(mine.file()).toBeNull();

		const theirs = fakeOps({ pid: 100, file: "200", alive: [200] });
		releaseVoiceLock(theirs.ops);
		expect(theirs.file()).toBe("200"); // never clobbered
	});
});
