import type { IpcRenderer, IpcRendererEvent } from "electron";
import type { DictationAvailability, DictationMessage } from "./dictation";

/** A surface's line to main's dictation engine (see main/dictation). */
export type DictationTransport = {
	/**
	 * Starts a run; main tags its events with `run`. Resolves to whether main
	 * accepted the surface (a hidden or untrusted one is refused and hears nothing).
	 * `locale` is a BCP 47 tag; main falls back to the app's own when it is omitted.
	 */
	start(run: number, locale?: string): Promise<boolean>;
	/** Ends the audio; the final wording follows as "end". */
	stop(): Promise<void>;
	/** Ends the run at once. */
	cancel(): Promise<void>;
	/** Whether this device can dictate in `locale` right now. */
	availability(locale: string): Promise<DictationAvailability>;
	onEvent(listener: (event: DictationMessage) => void): () => void;
};

/** The transport over a preload's ipcRenderer: the shell's bridge and the annotation overlay share it. */
export function dictationIpc(ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">): DictationTransport {
	return {
		start: async (run, locale) => (await ipc.invoke("dictation:start", run, locale)) === true,
		stop: () => ipc.invoke("dictation:stop") as Promise<void>,
		cancel: () => ipc.invoke("dictation:cancel") as Promise<void>,
		availability: (locale) => ipc.invoke("dictation:availability", locale) as Promise<DictationAvailability>,
		onEvent: (listener) => {
			const handler = (_event: IpcRendererEvent, message: DictationMessage) => listener(message);
			ipc.on("dictation:event", handler);
			return () => {
				ipc.removeListener("dictation:event", handler);
			};
		},
	};
}
