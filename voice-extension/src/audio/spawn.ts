/**
 * Subprocess spawn seam for audio I/O. Isolating `Bun.spawn` behind these
 * interfaces lets capture/playback be unit-tested (including the /voice on→off→on
 * restart lifecycle, barge-in flush, and backend-death fallback) with fake
 * processes — no real recorder or player, no mic permission, no audio hardware.
 */

/** Minimal writable sink (matches Bun's FileSink surface we use). */
export interface PcmSink {
	write(chunk: Uint8Array): number | Promise<number>;
	flush(): number | Promise<number>;
}

export interface CaptureProc {
	stdout: ReadableStream<Uint8Array>;
	kill(): void;
}

export interface PlaybackProc {
	stdin: PcmSink;
	kill(): void;
	/** Resolves when the process exits (any reason). Fakes may omit it. */
	exited?: Promise<void>;
	/** Last captured stderr output, for diagnostics on unexpected death. */
	stderrTail?(): string;
}

export type CaptureSpawn = (cmd: string, args: string[]) => CaptureProc;
export type PlaybackSpawn = (cmd: string, args: string[]) => PlaybackProc;

export const defaultCaptureSpawn: CaptureSpawn = (cmd, args) => {
	const proc = Bun.spawn([cmd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	return {
		stdout: proc.stdout,
		kill: () => {
			try {
				proc.kill("SIGKILL");
			} catch {}
		},
	};
};

const STDERR_TAIL_MAX = 512;

export const defaultPlaybackSpawn: PlaybackSpawn = (cmd, args) => {
	const proc = Bun.spawn([cmd, ...args], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
	let tail = "";
	void (async () => {
		try {
			const decoder = new TextDecoder();
			for await (const chunk of proc.stderr) {
				tail = (tail + decoder.decode(chunk)).slice(-STDERR_TAIL_MAX);
			}
		} catch {}
	})();
	return {
		stdin: proc.stdin,
		kill: () => {
			try {
				proc.kill("SIGKILL");
			} catch {}
		},
		exited: proc.exited.then(() => undefined),
		stderrTail: () => tail.trim(),
	};
};
