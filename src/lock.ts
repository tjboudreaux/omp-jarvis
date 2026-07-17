/**
 * Cross-session voice lock. There is one microphone and one speaker per
 * machine: if two omp sessions both ran voice, a single utterance would drive
 * two coding agents and two overlapping replies. A pid lockfile at
 * `~/.omp/agent/voice.lock` makes `/voice on` exclusive across processes.
 *
 * Self-healing: a hard-killed omp (SIGKILL) leaves the file behind, but the
 * recorded pid is dead — the next `/voice on` detects that and steals the lock.
 * File ops are injected for unit tests.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

export interface LockOps {
	read(): string | null;
	write(text: string): void;
	remove(): void;
	isAlive(pid: number): boolean;
	pid: number;
}

export function defaultLockOps(path = `${homedir()}/.omp/agent/voice.lock`): LockOps {
	return {
		read: () => {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return null;
			}
		},
		write: (text) => {
			try {
				mkdirSync(dirname(path), { recursive: true });
			} catch {}
			writeFileSync(path, text);
		},
		remove: () => {
			try {
				unlinkSync(path);
			} catch {}
		},
		isAlive: (pid) => {
			try {
				process.kill(pid, 0); // signal 0 = existence probe, sends nothing
				return true;
			} catch {
				return false;
			}
		},
		pid: process.pid,
	};
}

export type LockResult = { ok: true; stalePid?: number } | { ok: false; holderPid: number };

/** Try to become the machine's voice session. Steals stale (dead-pid) locks. */
export function acquireVoiceLock(ops: LockOps): LockResult {
	const raw = ops.read();
	const holder = raw === null ? Number.NaN : Number.parseInt(raw.trim(), 10);
	if (Number.isFinite(holder) && holder !== ops.pid && ops.isAlive(holder)) {
		return { ok: false, holderPid: holder };
	}
	ops.write(String(ops.pid));
	const stale = Number.isFinite(holder) && holder !== ops.pid ? holder : undefined;
	return stale !== undefined ? { ok: true, stalePid: stale } : { ok: true };
}

/** Release only if we are the holder (never clobber another live session's lock). */
export function releaseVoiceLock(ops: LockOps): void {
	const raw = ops.read();
	if (raw !== null && Number.parseInt(raw.trim(), 10) === ops.pid) ops.remove();
}
