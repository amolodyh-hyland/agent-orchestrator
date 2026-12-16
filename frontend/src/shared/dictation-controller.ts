import type { DictationErrorCode, DictationMessage } from "./dictation";
import type { DictationTransport } from "./dictation-ipc";

export type DictationPhase = "idle" | "starting" | "listening" | "finishing";

/** How a run ended: its final wording arrived, the surface halted it, another surface took over, or it failed or was refused. */
export type DictationOutcome = "result" | "halted" | "superseded" | "failed" | "refused";

/** What a surface does with its dictation: the chat composer (useDictation) or the annotation composer. */
type DictationSurface = {
	onPhase(phase: DictationPhase): void;
	/** Shows the transcript so far in place of the previous one. */
	onText(text: string): void;
	/** The run ended: its words kept as typed text, or removed. */
	onEnd(keep: boolean, outcome?: DictationOutcome): void;
	/** The helper failed; the run has already ended. */
	onError(message: string, code?: DictationErrorCode): void;
	/**
	 * Whether a failed run keeps the words dictated so far (the default) or
	 * removes them. The chat composer removes them, as a cancelled run does.
	 */
	keepOnError?: boolean;
};

export type DictationController = {
	readonly phase: DictationPhase;
	/** `locale` is a BCP 47 tag; main falls back to the app's own when it is omitted. */
	start(locale?: string): void;
	/** Ends the audio and waits for the recognizer's final wording. */
	stop(): void;
	/** Ends the run here, without telling main (which already replaced the helper). */
	end(keep?: boolean): void;
	/** Stops listening at once, keeping or dropping the dictated text. */
	halt(keep?: boolean): void;
	/** Cancels a running dictation for a surface that is going away. */
	dispose(): void;
};

/** Numbers each dictation this renderer starts; main tags the run's events with it. */
let lastRun = 0;

/** One run at a time for one surface, listening only while it runs. */
export function createDictationController(transport: DictationTransport, surface: DictationSurface): DictationController {
	let phase: DictationPhase = "idle";
	let run = 0;
	let unsubscribe: (() => void) | null = null;

	const setPhase = (next: DictationPhase) => {
		phase = next;
		surface.onPhase(next);
	};
	const release = () => {
		unsubscribe?.();
		unsubscribe = null;
	};
	const end = (keep = true, outcome: DictationOutcome = "halted") => {
		if (phase === "idle") return;
		release();
		run = 0;
		setPhase("idle");
		surface.onEnd(keep, outcome);
	};

	const onEvent = (event: DictationMessage) => {
		// A late event from an earlier run, possibly another surface's.
		if (event.run !== run) return;
		switch (event.type) {
			case "listening":
			case "finishing":
				setPhase(event.type);
				break;
			case "text":
				surface.onText(event.text);
				break;
			case "end":
				surface.onText(event.text);
				end(true, "result");
				break;
			case "error":
				end(surface.keepOnError ?? true, "failed");
				surface.onError(event.message, event.code);
				break;
			case "exit":
				end(surface.keepOnError ?? true, "failed");
				surface.onError("Dictation stopped unexpectedly.", "failed");
				break;
			case "superseded":
				end(true, "superseded");
				break;
		}
	};

	return {
		get phase() {
			return phase;
		},
		start(locale) {
			if (phase !== "idle") return;
			const started = ++lastRun;
			run = started;
			unsubscribe = transport.onEvent(onEvent);
			setPhase("starting");
			// Main refuses a surface that may not dictate now (a hidden tab, say) and
			// sends nothing for it, so end the run here rather than wait.
			const refused = () => {
				if (run === started) end(true, "refused");
			};
			// A start that throws is a failure to report; a refusal is not.
			const failed = () => {
				if (run !== started) return;
				end(surface.keepOnError ?? true, "failed");
				surface.onError("Dictation could not start.", "failed");
			};
			transport.start(started, locale).then((ok) => ok || refused(), failed);
		},
		stop() {
			if (phase === "idle" || phase === "finishing") return;
			setPhase("finishing");
			void transport.stop();
		},
		end,
		halt(keep = true) {
			if (phase === "idle") return;
			end(keep);
			void transport.cancel();
		},
		dispose() {
			if (phase === "idle") return;
			release();
			run = 0;
			phase = "idle";
			void transport.cancel();
		},
	};
}
