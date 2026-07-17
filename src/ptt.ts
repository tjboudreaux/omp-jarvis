/**
 * Push-to-talk input handling.
 *
 * True hold-to-talk needs key-release events, which only exist under the Kitty
 * keyboard protocol. Where Kitty is inactive we fall back to press-to-toggle
 * (first press starts, second press ends). Key predicates are injected so the
 * press/hold/release/toggle logic is unit-testable without a live terminal.
 */
import { isKeyRelease, isKittyProtocolActive, type KeyId, matchesKey } from "@oh-my-pi/pi-tui";

export interface PttHooks {
	/** Begin capturing/appending a spoken turn. */
	onPressStart(): void;
	/** End the turn (commit + request a response). */
	onPressEnd(): void;
}

/**
 * Strip a Kitty event-type suffix (`:2` repeat / `:3` release) so the sequence
 * parses as its base key — pi-tui's parseKey/matchesKey do not recognize
 * event-typed sequences as keys at all.
 */
export function normalizeKittyEventType(data: string): string {
	return data.replace(/:[23](?=[u~ABCDHF]$)/, "");
}

/** Key predicates (injected for tests; defaults use the real pi-tui protocol state). */
export interface KeyOps {
	isKitty(): boolean;
	matches(data: string, key: KeyId): boolean;
	isRelease(data: string): boolean;
}

const defaultKeyOps: KeyOps = {
	isKitty: () => isKittyProtocolActive(),
	matches: (data, key) => matchesKey(data, key),
	isRelease: (data) => isKeyRelease(data),
};

export type TerminalInputResult = { consume?: boolean; data?: string } | undefined;

export class PushToTalk {
	#keys: KeyId[];
	#hooks: PttHooks;
	#ops: KeyOps;
	#holding = false;
	#toggled = false;
	#dispose: (() => void) | undefined;

	/**
	 * `key` accepts one binding or several (any of them talks). Multiple
	 * bindings exist for keyboards where one physical chord is OS-intercepted —
	 * e.g. MacBook F-keys default to media functions, so users bind both "f9"
	 * (delivered when fn+F9 is pressed) and an fn-free chord like "ctrl+space".
	 */
	constructor(key: KeyId | KeyId[], hooks: PttHooks, ops: KeyOps = defaultKeyOps) {
		this.#keys = Array.isArray(key) ? key : [key];
		this.#hooks = hooks;
		this.#ops = ops;
	}

	/** Install the raw-input handler via ctx.ui.onTerminalInput. */
	install(onTerminalInput: (handler: (data: string) => TerminalInputResult) => () => void): void {
		this.dispose();
		this.#dispose = onTerminalInput((data) => this.handle(data));
	}

	/** Process one raw input chunk. Exposed for tests. */
	handle(data: string): TerminalInputResult {
		const isRelease = this.#ops.isRelease(data);
		// Kitty RELEASE sequences carry an event-type suffix (`CSI …;mods:3u`)
		// that pi-tui's parseKey/matchesKey does not recognize as a key at all —
		// so matching the raw release data can never succeed, the release is
		// dropped, and hold-to-talk gets stuck "holding" forever. Strip the
		// `:2`/`:3` event type so the release matches the same binding its press did.
		const matchable = isRelease ? normalizeKittyEventType(data) : data;
		if (!this.#keys.some((k) => this.#ops.matches(matchable, k))) return undefined;

		if (this.#ops.isKitty()) {
			// Hold-to-talk: press-down starts, release ends.
			if (isRelease) {
				if (this.#holding) {
					this.#holding = false;
					this.#hooks.onPressEnd();
				}
			} else if (!this.#holding) {
				this.#holding = true;
				this.#hooks.onPressStart();
			}
			return { consume: true };
		}

		// No key-release events available: toggle on each key-down.
		if (!isRelease) {
			this.#toggled = !this.#toggled;
			if (this.#toggled) this.#hooks.onPressStart();
			else this.#hooks.onPressEnd();
		}
		return { consume: true };
	}

	/** True while a turn is being captured (held or toggled on). */
	isActive(): boolean {
		return this.#holding || this.#toggled;
	}

	dispose(): void {
		this.#dispose?.();
		this.#dispose = undefined;
		this.#holding = false;
		this.#toggled = false;
	}
}
