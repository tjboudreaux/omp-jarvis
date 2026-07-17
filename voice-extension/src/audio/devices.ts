/**
 * Platform command matrices for microphone capture and raw-PCM playback.
 *
 * Both directions use signed 16-bit little-endian mono PCM at 24 kHz — the wire
 * format of the OpenAI Realtime API (`pcm16`) — so no resampling or float
 * conversion is needed between the device subprocesses and the socket.
 *
 * Adapted from omp's proven command sets in `src/stt/recorder.ts` (capture) and
 * `src/tts/streaming-player.ts` (playback), changed from Kokoro's 16 kHz/f32 to
 * the realtime 24 kHz/s16le contract. Selection is dependency-injected
 * (`platform` + `which`) so it is unit-testable without spawning anything.
 */

/** Realtime API PCM format: 24 kHz, mono, signed 16-bit LE. */
export const SAMPLE_RATE = 24_000;
export const CHANNELS = 1;
/** Bytes per second of s16le mono @ 24 kHz = 24000 * 2. Used for ms<->bytes. */
export const BYTES_PER_SECOND = SAMPLE_RATE * 2 * CHANNELS;
/** ms of s16le mono audio in `bytes` (48 bytes per ms @ 24 kHz). */
export function bytesToMs(bytes: number): number {
	return (bytes / BYTES_PER_SECOND) * 1000;
}

export interface DeviceCommand {
	cmd: string;
	args: string[];
}

/** PATH lookup seam. Returns the resolved absolute path, or null when absent. */
export type Which = (bin: string) => string | null;

const bunWhich: Which = (bin) => Bun.which(bin);

export interface DeviceLookup {
	platform?: NodeJS.Platform;
	which?: Which;
}

/**
 * Ordered candidate commands that capture the default mic as raw s16le mono
 * @ 24 kHz to stdout (`pipe:1` / `-`). First spawnable wins at runtime.
 *
 * - darwin: SoX (`-d`) → ffmpeg (`avfoundation`).
 * - linux/other POSIX: SoX (`-d`) → ffmpeg (`pulse`) → `arecord`.
 * - win32: SoX (`waveaudio 0`). ffmpeg dshow is omitted (no reliable default device).
 */
export function captureCommandsFor(lookup: DeviceLookup = {}): DeviceCommand[] {
	const platform = lookup.platform ?? process.platform;
	const which = lookup.which ?? bunWhich;
	const rate = String(SAMPLE_RATE);
	const commands: DeviceCommand[] = [];

	const sox = which("sox");
	if (sox) {
		const input = platform === "win32" ? ["-t", "waveaudio", "0"] : ["-d"];
		commands.push({
			cmd: sox,
			args: [...input, "-r", rate, "-c", "1", "-b", "16", "-e", "signed-integer", "-t", "raw", "-"],
		});
	}

	// ffmpeg capture only where it has a reliable default-device selector: macOS
	// (avfoundation :default) and Linux (pulse default). Windows dshow requires an
	// enumerated device name (no usable "default"), so it is deliberately omitted —
	// Windows capture uses SoX `waveaudio 0` above, and startup fails with an
	// install hint if SoX is absent.
	const ffmpeg = which("ffmpeg");
	if (ffmpeg && platform !== "win32") {
		const input = platform === "darwin" ? ["-f", "avfoundation", "-i", ":default"] : ["-f", "pulse", "-i", "default"];
		commands.push({
			cmd: ffmpeg,
			// nobuffer/low_delay + per-packet flush: without these ffmpeg buffers
			// ~1.5s of device input before emitting to the pipe (measured), which
			// delays the user's speech reaching server VAD by the same amount.
			args: [
				"-loglevel", "error", "-nostdin", "-fflags", "nobuffer", "-flags", "low_delay",
				...input,
				"-ar", rate, "-ac", "1", "-f", "s16le", "-flush_packets", "1", "pipe:1",
			],
		});
	}

	// arecord is ALSA (Linux-only); never on macOS/Windows.
	if (platform !== "win32" && platform !== "darwin") {
		const arecord = which("arecord");
		if (arecord) {
			commands.push({ cmd: arecord, args: ["-q", "-f", "S16_LE", "-r", rate, "-c", "1", "-t", "raw", "-"] });
		}
	}

	return commands;
}

/**
 * Ordered candidate commands for a persistent player that reads raw s16le mono
 * @ 24 kHz from stdin (`pipe:0` / `-`) and plays to the default output device.
 *
 * - darwin: ffmpeg (AudioToolbox) → SoX `play` (coreaudio).
 * - linux/other POSIX: ffmpeg (`pulse` then `alsa`) → `paplay` → `aplay`.
 * - win32: SoX (`waveaudio -d`). ffmpeg Windows audio output is build-dependent; omitted.
 */
export function playbackCommandsFor(lookup: DeviceLookup = {}): DeviceCommand[] {
	const platform = lookup.platform ?? process.platform;
	const which = lookup.which ?? bunWhich;
	const rate = String(SAMPLE_RATE);
	// Low-latency piped input: without nobuffer/low_delay + tiny probe, ffmpeg
	// holds ~1.6s of streamed stdin before opening the output device (measured
	// with realtime-paced chunks) — heard as a long text→speech lag. With these
	// flags the device opens in ~0.2s. -flush_packets 1 (output side) pushes
	// each packet straight to the device.
	const input = [
		"-loglevel", "error", "-nostdin", "-fflags", "nobuffer", "-flags", "low_delay",
		"-probesize", "32", "-analyzeduration", "0",
		"-f", "s16le", "-ar", rate, "-ac", "1", "-i", "pipe:0",
	];
	const commands: DeviceCommand[] = [];
	const ffmpeg = which("ffmpeg");

	if (platform === "darwin") {
		// AudioToolbox output device: the "filename" is the device selector; empty/`-`
		// selects the default output device (ffmpeg's documented form, portable across
		// builds). Both `-` and `default` play here, but `-` is the canonical choice.
		if (ffmpeg) commands.push({ cmd: ffmpeg, args: [...input, "-flush_packets", "1", "-f", "audiotoolbox", "-"] });
		const play = which("play");
		if (play) {
			commands.push({
				cmd: play,
				args: ["-q", "-t", "raw", "-e", "signed-integer", "-b", "16", "-r", rate, "-c", "1", "-"],
			});
		}
		return commands;
	}

	if (platform === "win32") {
		// SoX's `waveaudio` device streams raw stdin to the default Windows output
		// device (proven, low-latency). Preferred over ffmpeg, whose Windows audio
		// output devices are build-dependent. No temp-WAV path: writing a WAV per
		// chunk cannot sustain a realtime stream. If SoX is absent, this list is
		// empty and the controller fails startup with an install hint.
		const sox = which("sox");
		if (sox) {
			commands.push({
				cmd: sox,
				args: ["-q", "-t", "raw", "-r", rate, "-c", "1", "-b", "16", "-e", "signed-integer", "-", "-t", "waveaudio", "-d"],
			});
		}
		return commands;
	}

	if (ffmpeg) {
		commands.push({ cmd: ffmpeg, args: [...input, "-flush_packets", "1", "-f", "pulse", "default"] });
		commands.push({ cmd: ffmpeg, args: [...input, "-flush_packets", "1", "-f", "alsa", "default"] });
	}
	const paplay = which("paplay");
	if (paplay) commands.push({ cmd: paplay, args: ["--raw", `--rate=${rate}`, "--format=s16le", "--channels=1"] });
	const aplay = which("aplay");
	if (aplay) commands.push({ cmd: aplay, args: ["-q", "-f", "S16_LE", "-r", rate, "-c", "1", "-"] });
	return commands;
}
