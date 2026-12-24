import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { app, ipcMain, type WebContents } from "electron";
import type { DictationAuthorization, DictationEvent, DictationMessage } from "../shared/dictation";

/** A plain BCP-47 tag; anything else is dropped rather than passed to the helper. */
const languageTag = /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/;

/** Where the native helper lives under the app's resources (or app path in dev). */
export function dictationHelperPath(platform: NodeJS.Platform, root: string): string | undefined {
	if (platform === "darwin") return path.join(root, "dictation-helper", "Orchestrator.app", "Contents", "MacOS", "Orchestrator");
	// Fork: the Windows built-in offline recognizer (System.Speech), compiled by the Windows build.
	if (platform === "win32") return path.join(root, "dictation-helper", "ao-dictation.exe");
	return undefined;
}

/**
 * The macOS helper's arguments for a start request; exported for its test. Audio stays on the Mac
 * unless the surface says the person allowed Apple's servers (`onDeviceOnly: false`, from the
 * "Allow Apple's servers" setting); anything else, a missing option included, keeps it on-device.
 */
export function dictationHelperArgs(options?: unknown): string[] {
	const parsed = typeof options === "object" && options !== null ? (options as { language?: unknown; onDeviceOnly?: unknown }) : {};
	const args: string[] = parsed.onDeviceOnly === false ? [] : ["--on-device-only"];
	const language = typeof parsed.language === "string" ? parsed.language.trim() : "";
	if (language && language.length <= 35 && languageTag.test(language)) args.push("--language", language);
	return args;
}

/** The Windows helper takes a mode and a culture name; with no valid language it listens in US English. */
export function windowsDictationHelperArgs(options?: unknown): string[] {
	const parsed = typeof options === "object" && options !== null ? (options as { language?: unknown }) : {};
	const language = typeof parsed.language === "string" ? parsed.language.trim().replace("_", "-") : "";
	return ["--record", language && language.length <= 35 && languageTag.test(language) ? language : "en-US"];
}

const MAX_TEXT = 32_768;

/** The Windows helper's own first names for events, and its coded errors, as the canonical events. */
const WINDOWS_ERRORS: Record<string, string> = {
	unsupported: "Dictation is not available on this device.",
	unavailable: "Dictation is not available.",
	busy: "Dictation is already running.",
	timeout: "Dictation took too long and stopped.",
	failed: "Dictation stopped unexpectedly.",
};

export function normalizeHelperEvent(value: unknown): DictationEvent | undefined {
	if (!value || typeof value !== "object" || !("type" in value)) return undefined;
	const line = value as Record<string, unknown>;
	switch (line.type) {
		case "listening":
		case "recording":
			return { type: "listening" };
		case "finishing":
		case "capture-stopped":
			return { type: "finishing" };
		case "end":
		case "result":
			return typeof line.text === "string" && line.text.length <= MAX_TEXT ? { type: "end", text: line.text } : undefined;
		case "text":
			return typeof line.text === "string" && line.text.length <= MAX_TEXT ? { type: "text", text: line.text } : undefined;
		case "levels":
			return Array.isArray(line.values) && line.values.length <= 1024
				&& line.values.every((level) => typeof level === "number" && Number.isFinite(level) && level >= 0 && level <= 1)
				? { type: "levels", values: line.values as number[] }
				: undefined;
		case "cancelled":
			return { type: "exit" };
		case "superseded":
		case "exit":
			return { type: line.type };
		case "error":
			// A coded Windows error gets this app's wording; the macOS helper's message is passed on.
			if (typeof line.error === "string") return { type: "error", message: WINDOWS_ERRORS[line.error] ?? WINDOWS_ERRORS.failed! };
			return typeof line.message === "string" ? { type: "error", message: line.message.slice(0, 500) } : undefined;
		default:
			return undefined;
	}
}

// One dictation at a time, run by the native helper and streamed to the surface
// that started it: the shell renderer, or a browser page's annotation composer
// (see `isAllowedSender`). Returns `stop`, which finishes a running dictation
// and keeps its text.
export function registerDictationIpc(
	helperPath: string,
	isAllowedSender: (sender: WebContents) => boolean,
): { stop(): void } {
	let helper: ChildProcess | null = null;
	let owner: WebContents | null = null;
	/** The run number the owner gave for the running dictation. */
	let ownerRun = 0;
	const watched = new WeakSet<WebContents>();
	const stop = () => {
		helper?.stdin?.write("stop\n");
	};
	const cancel = () => {
		// The Windows helper has no cancel command; ending the process ends the recording.
		if (process.platform === "win32") helper?.kill();
		else helper?.stdin?.write("cancel\n");
		helper = null;
		owner = null;
	};
	app.on("will-quit", () => helper?.kill());

	// Asking macOS for access shows its system prompts, which take focus from the
	// app window, and losing focus stops dictation (see main.ts). So the asking is
	// done by a helper of its own that nothing else can stop, one process for both
	// prompts, before any dictation starts. Granted access is remembered for the
	// session; macOS itself never asks again once the user has answered.
	let authorized = false;
	let authorizing: Promise<DictationAuthorization> | null = null;
	const authorize = (): Promise<DictationAuthorization> =>
		authorized
			? Promise.resolve({ granted: true })
			: (authorizing ??= new Promise<DictationAuthorization>((resolve) => {
					const child = spawn(helperPath, ["--authorize"], { stdio: ["ignore", "pipe", "ignore"] });
					let answer: DictationAuthorization | undefined;
					createInterface({ input: child.stdout! }).on("line", (line) => {
						try {
							const message = JSON.parse(line) as { type?: string; granted?: boolean; message?: string };
							if (message.type === "authorization")
								answer = { granted: message.granted === true, message: message.message };
						} catch {
							// Not a protocol line.
						}
					});
					const onQuit = () => child.kill();
					app.once("will-quit", onQuit);
					const timeout = setTimeout(() => child.kill(), 180_000);
					child.on("error", () => {
						clearTimeout(timeout);
						app.off("will-quit", onQuit);
						resolve({ granted: false, message: "Dictation is not available." });
					});
					child.on("close", () => {
						clearTimeout(timeout);
						app.off("will-quit", onQuit);
						const result = answer ?? {
							granted: false,
							message: "Could not check microphone and speech recognition access.",
						};
						if (result.granted) authorized = true;
						resolve(result);
					});
				}).finally(() => {
					authorizing = null;
				}));

	ipcMain.handle("dictation:authorize", (event): Promise<DictationAuthorization> | DictationAuthorization => {
		if (!isAllowedSender(event.sender)) return { granted: false };
		if (process.platform !== "darwin") return { granted: true };
		return authorize();
	});

	// A surface that closes, crashes or leaves its page mid-dictation cannot
	// cancel; stop listening for it.
	const watch = (sender: WebContents) => {
		if (watched.has(sender)) return;
		watched.add(sender);
		const release = () => {
			if (owner === sender) cancel();
		};
		sender.once("destroyed", release);
		sender.on("render-process-gone", release);
		sender.on("did-navigate", release);
	};

	// Resolves to whether the dictation started, so a refused surface does not
	// wait for events that never come.
	ipcMain.handle("dictation:start", (event, run: unknown, options?: unknown): boolean => {
		if ((process.platform !== "darwin" && process.platform !== "win32") || !isAllowedSender(event.sender)) return false;
		const sender = event.sender;
		const runId = typeof run === "number" && Number.isSafeInteger(run) ? run : 0;
		const previous = helper;
		// Another surface's dictation ends here; tell it, since the helper it was
		// listening to goes quiet. Within one renderer the new owner ends the old one.
		if (previous && owner && owner !== sender && !owner.isDestroyed())
			owner.send("dictation:event", { type: "superseded", run: ownerRun } satisfies DictationMessage);
		const child = spawn(helperPath, process.platform === "win32" ? windowsDictationHelperArgs(options) : dictationHelperArgs(options), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
		helper = child;
		owner = sender;
		ownerRun = runId;
		watch(sender);
		// A helper that was replaced or cancelled is still shutting down; its
		// events, exit included, belong to a dictation that already ended.
		const send = (message: DictationEvent) => {
			if (helper === child && !sender.isDestroyed()) sender.send("dictation:event", { ...message, run: runId } satisfies DictationMessage);
		};
		previous?.kill();
		// A stop written while the helper is exiting would otherwise throw EPIPE in main.
		child.stdin?.on("error", () => undefined);
		createInterface({ input: child.stdout! }).on("line", (line) => {
			try {
				const event = normalizeHelperEvent(JSON.parse(line));
				if (!event) return;
				if (helper === child && event.type === "error") authorized = false;
				send(event);
			} catch {
				// Not a protocol line.
			}
		});
		child.on("error", () => send({ type: "error", message: "Dictation is not available." }));
		// "close", not "exit": exit can arrive before the last stdout lines, so the
		// renderer would hear "exit" ahead of the helper's final "end".
		child.on("close", () => {
			send({ type: "exit" });
			if (helper === child) {
				helper = null;
				owner = null;
			}
		});
		return true;
	});

	// Only the surface that started the running dictation may stop or cancel it.
	ipcMain.handle("dictation:stop", (event) => {
		if (event.sender === owner) stop();
	});

	ipcMain.handle("dictation:cancel", (event) => {
		if (event.sender === owner) cancel();
	});

	return { stop };
}
