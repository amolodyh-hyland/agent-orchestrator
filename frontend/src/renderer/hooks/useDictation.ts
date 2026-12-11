import { useCallback, useEffect, useRef, useState } from "react";
import type { DictationAvailability, DictationErrorCode } from "../../shared/dictation";
import { createDictationController, type DictationController, type DictationPhase } from "../../shared/dictation-controller";
import type { DictationTransport } from "../../shared/dictation-ipc";
import { aoBridge } from "../lib/bridge";

/** What the composer shows: the controller's "listening" is "recording" here. */
type Phase = "idle" | "starting" | "recording" | "finishing";

const PHASES: Record<DictationPhase, Phase> = { idle: "idle", starting: "starting", listening: "recording", finishing: "finishing" };

/** The composer whose dictation is running; starting another in this window ends it first. */
let owner: { end(keep: boolean): void } | null = null;

/**
 * Dictation for one composer, on the shared controller and transport (the same
 * ones the browser annotation composer uses). The composer sees streaming text
 * (`onPartialTranscript`), the final wording (`onTranscript`), and the end of
 * the run (`onTranscriptEnd`, true when the words are kept).
 */
export function useDictation({ disabled, scope, locale, onTranscript, onPartialTranscript, onTranscriptEnd, bridge = aoBridge.dictation }: {
	disabled: boolean;
	scope: string | undefined;
	locale: string;
	onTranscript: (text: string) => void;
	onPartialTranscript?: (text: string) => void;
	onTranscriptEnd?: (keep: boolean) => void;
	bridge?: DictationTransport;
}) {
	const [availability, setAvailability] = useState<DictationAvailability>({ available: false, error: "unavailable" });
	const [availabilityChecked, setAvailabilityChecked] = useState(false);
	const [controllerPhase, setPhase] = useState<Phase>("idle");
	// Accepting a stop request is not evidence the microphone closed: the composer keeps showing
	// the recording until the native side reports that it is finishing.
	const [nativeFinishing, setNativeFinishing] = useState(false);
	const phase: Phase = controllerPhase === "finishing" && !nativeFinishing ? "recording" : controllerPhase;
	const [error, setError] = useState<DictationErrorCode>();
	const insert = useRef(onTranscript);
	insert.current = onTranscript;
	const partial = useRef(onPartialTranscript);
	partial.current = onPartialTranscript;
	const finish = useRef(onTranscriptEnd);
	finish.current = onTranscriptEnd;
	const blocked = useRef(disabled);
	blocked.current = disabled;
	const lastText = useRef("");
	const controller = useRef<DictationController | undefined>(undefined);
	const self = useRef<{ end(keep: boolean): void }>({ end: (keep) => controller.current?.end(keep) });

	const ensure = useCallback((): DictationController | undefined => {
		if (!bridge) return undefined;
		const observed: DictationTransport = {
			...bridge,
			onEvent: (listener) => bridge.onEvent((event) => {
				if (event.type === "finishing") setNativeFinishing(true);
				listener(event);
			}),
		};
		controller.current ??= createDictationController(observed, {
			onPhase: (next) => {
				if (next === "idle" || next === "starting") setNativeFinishing(false);
				setPhase(PHASES[next]);
			},
			onText: (text) => {
				lastText.current = text;
				if (!blocked.current) partial.current?.(text);
			},
			onEnd: (keep, outcome) => {
				const text = lastText.current;
				lastText.current = "";
				if (owner === self.current) owner = null;
				if (outcome === "result") {
					const kept = !blocked.current;
					if (kept && text) insert.current(text);
					finish.current?.(kept);
				} else finish.current?.(keep);
			},
			onError: (_message, code) => setError(code ?? "failed"),
			// A failed run removes its words, as a cancelled one does.
			keepOnError: false,
		});
		return controller.current;
	}, [bridge]);

	const cancel = useCallback(() => controller.current?.halt(false), []);
	const detach = useCallback(() => controller.current?.halt(true), []);

	// A new bridge, language or scope ends a run in progress: its words no longer belong here.
	useEffect(() => {
		let disposed = false;
		setAvailability({ available: false, error: "unavailable" });
		setAvailabilityChecked(false);
		setError(undefined);
		const refresh = (event?: Event) => {
			if ((controller.current && controller.current.phase !== "idle") || event?.target instanceof Node) return;
			void (bridge?.availability(locale) ?? Promise.resolve({ available: false, error: "unsupported" } as const))
				.then((result) => {
					if (disposed) return;
					setAvailabilityChecked(true);
					if (result.available) setError(undefined);
					setAvailability((previous) => previous.available === result.available && (previous.available || (!result.available && previous.error === result.error)) ? previous : result);
				})
				.catch(() => { if (!disposed) { setAvailabilityChecked(true); setAvailability({ available: false, error: "unavailable" }); } });
		};
		refresh();
		window.addEventListener("focus", refresh);
		return () => { disposed = true; window.removeEventListener("focus", refresh); cancel(); };
	}, [bridge, cancel, locale, scope]);

	useEffect(() => {
		if (disabled) cancel();
	}, [cancel, disabled]);

	useEffect(() => {
		const hidden = () => { if (document.hidden) cancel(); };
		document.addEventListener("visibilitychange", hidden);
		return () => { document.removeEventListener("visibilitychange", hidden); cancel(); };
	}, [cancel]);

	const start = useCallback(async () => {
		const running = controller.current;
		if (blocked.current || (running && running.phase !== "idle") || !availability.available) return;
		const next = ensure();
		if (!next) return;
		owner?.end(true);
		owner = self.current;
		lastText.current = "";
		setError(undefined);
		next.start(locale);
	}, [availability, ensure, locale]);

	const stop = useCallback(async () => {
		if (controller.current?.phase === "listening") controller.current.stop();
	}, []);

	return {
		availability,
		availabilityChecked,
		phase,
		active: phase !== "idle",
		error,
		start,
		stop,
		cancel,
		detach,
		requestId: undefined as string | undefined,
		isActive: () => controller.current !== undefined && controller.current.phase !== "idle",
	};
}
