import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import {
	DICTATION_ERROR_MESSAGES,
	dictationLocale,
	type DictationAvailability,
	type DictationEngine,
	type DictationEvent,
	type DictationMessage,
} from "../shared/dictation";

// One dictation at a time, run by a native engine (macOS or Windows helper) and
// streamed to the surface that started it: the shell renderer, or a browser
// page's annotation composer (see `isAllowedSender`). Both surfaces use the same
// transport (shared/dictation-ipc) and controller (shared/dictation-controller).
// Returns a cancel function; `stop` finishes a running dictation and keeps its text.
export function registerDictationIpc({ ipcMain, isAllowedSender, createEngine, defaultLocale }: {
	ipcMain: Pick<IpcMain, "handle">;
	/** Whether this sender, in this frame, may dictate now (a hidden tab or foreign page may not). */
	isAllowedSender: (sender: WebContents, frame: IpcMainInvokeEvent["senderFrame"]) => boolean;
	createEngine: () => DictationEngine;
	/** The language dictated in when the surface names none, as a BCP 47 tag. */
	defaultLocale: () => string;
}): (() => void) & { stop(): void } {
	type Run = { id: number; owner: WebContents; engine: DictationEngine; cleanup: () => void };
	let active: Run | undefined;

	const cancel = () => {
		const previous = active;
		active = undefined;
		previous?.cleanup();
		previous?.engine.cancel();
	};

	// A surface that closes, crashes or leaves its page mid-dictation cannot cancel.
	const watch = (owner: WebContents, run: () => Run | undefined) => {
		const release = () => {
			if (run() && active === run()) cancel();
		};
		const navigation = (_event: unknown, _url: string, _inPlace: boolean, mainFrame: boolean) => {
			if (mainFrame) release();
		};
		owner.once("destroyed", release);
		owner.once("render-process-gone", release);
		owner.on("did-start-navigation", navigation);
		return () => {
			owner.removeListener("destroyed", release);
			owner.removeListener("render-process-gone", release);
			owner.removeListener("did-start-navigation", navigation);
		};
	};

	// Resolves to whether the surface was accepted, so a refused one does not wait
	// for events that never come. Every later failure arrives as an "error" event.
	ipcMain.handle("dictation:start", (event, run: unknown, requested: unknown): boolean => {
		if (!isAllowedSender(event.sender, event.senderFrame)) return false;
		const owner = event.sender;
		const id = typeof run === "number" && Number.isSafeInteger(run) ? run : 0;
		const locale = dictationLocale(requested) ?? dictationLocale(defaultLocale()) ?? "en-US";
		const previous = active;
		// Another surface's dictation ends here; tell it, since the engine it was
		// listening to goes quiet. Within one renderer the new run ends the old one.
		if (previous && previous.owner !== owner && !previous.owner.isDestroyed())
			previous.owner.send("dictation:event", { type: "superseded", run: previous.id } satisfies DictationMessage);
		cancel();
		const engine = createEngine();
		let recording: Run | undefined;
		const send = (message: DictationEvent) => {
			if (!recording || active !== recording) return;
			// The last event of a run ends it; the engine has nothing more to say.
			if (message.type === "end" || message.type === "error" || message.type === "exit") cancel();
			if (!owner.isDestroyed()) owner.send("dictation:event", { ...message, run: id } satisfies DictationMessage);
		};
		recording = { id, owner, engine, cleanup: watch(owner, () => recording) };
		active = recording;
		try {
			engine.start(locale, send);
		} catch {
			send({ type: "error", message: DICTATION_ERROR_MESSAGES.failed, code: "failed" });
		}
		return true;
	});

	// Only the surface that started the running dictation may stop or cancel it.
	ipcMain.handle("dictation:stop", (event) => {
		if (active && event.sender === active.owner) active.engine.stop();
	});
	ipcMain.handle("dictation:cancel", (event) => {
		if (active && event.sender === active.owner) cancel();
	});

	ipcMain.handle("dictation:availability", async (event, requested: unknown): Promise<DictationAvailability> => {
		if (!isAllowedSender(event.sender, event.senderFrame)) return { available: false, error: "unsupported" };
		const locale = dictationLocale(requested);
		return locale ? createEngine().availability(locale) : { available: false, error: "unavailable" };
	});

	return Object.assign(cancel, { stop: () => active?.engine.stop() });
}
