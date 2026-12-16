/** Why a dictation could not run or ended early; the chat composer maps each to its own wording. */
export type DictationErrorCode = "unsupported" | "unavailable" | "permission" | "microphone" | "busy" | "timeout" | "failed";

export type DictationAvailability = { available: true } | { available: false; error: DictationErrorCode };

export type DictationEvent =
	| { type: "listening" }
	/** Loudness in 0...1, one value per 10 ms of audio, oldest first. */
	| { type: "levels"; values: number[] }
	| { type: "text"; text: string }
	/** Listening stopped; the final wording follows as "end". */
	| { type: "finishing" }
	| { type: "end"; text: string }
	/** `message` is always readable; `code` is set when the engine knows the cause. */
	| { type: "error"; message: string; code?: DictationErrorCode }
	/** Another surface started dictating; this one's run ends with what it has. */
	| { type: "superseded" }
	| { type: "exit" };

/**
 * An event as main delivers it: tagged with the run number the surface passed
 * to `dictation:start`, so a late event from an earlier run (a "superseded" in
 * flight, say) cannot end the run started after it.
 */
export type DictationMessage = DictationEvent & { run: number };

/**
 * The one boundary between main's dictation IPC and a platform's native
 * recognizer (macOS and Windows helpers). Engines speak only `DictationEvent`.
 */
export interface DictationEngine {
	availability(locale: string): Promise<DictationAvailability>;
	start(locale: string, emit: (event: DictationEvent) => void): void;
	stop(): void;
	cancel(): void;
}

export const DICTATION_ERROR_MESSAGES: Record<DictationErrorCode, string> = {
	unsupported: "Dictation is not supported on this device.",
	unavailable: "Dictation is not available.",
	permission: "Dictation needs microphone and speech recognition permission.",
	microphone: "The microphone could not be used.",
	busy: "Dictation is already running.",
	timeout: "Dictation timed out.",
	failed: "Dictation failed.",
};

export const DICTATION_ERROR_CODES = Object.keys(DICTATION_ERROR_MESSAGES) as DictationErrorCode[];

export function dictationLocale(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/.test(value) ? value : undefined;
}
