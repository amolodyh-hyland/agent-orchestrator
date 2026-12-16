import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import {
	DICTATION_ERROR_CODES,
	DICTATION_ERROR_MESSAGES,
	dictationLocale,
	type DictationAvailability,
	type DictationEngine,
	type DictationErrorCode,
	type DictationEvent,
} from "../shared/dictation";

export function dictationHelperPath(platform: NodeJS.Platform, root: string): string | undefined {
	if (platform !== "darwin" && platform !== "win32") return undefined;
	return platform === "win32"
		? path.join(root, "dictation-helper", "ao-dictation.exe")
		: path.join(root, "dictation-helper", "Orchestrator.app", "Contents", "MacOS", "Orchestrator");
}

const MAX_TEXT = 32_768;

/** An error event with the engine's own wording; a helper's message can carry private paths, so it is never passed on. */
export function dictationError(code: DictationErrorCode): DictationEvent {
	return { type: "error", message: DICTATION_ERROR_MESSAGES[code], code };
}

/**
 * The one place helper output becomes a dictation event. The macOS helper
 * speaks the canonical names (listening, finishing, end); the Windows helper
 * still uses its first names (recording, capture-stopped, result, cancelled).
 * Both are accepted and normalized here, so nothing downstream knows the
 * difference. An unknown or out-of-bounds line is undefined (a protocol failure).
 */
export function parseNativeDictationEvent(value: unknown): DictationEvent | undefined {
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
			// Only ever the helper's answer to a cancel this process asked for.
			return { type: "exit" };
		case "error": {
			const code = DICTATION_ERROR_CODES.find((known) => known === line.error);
			return code ? dictationError(code) : undefined;
		}
		default:
			return undefined;
	}
}

type Mode = "--record" | "--probe";

/**
 * Runs one native helper process per dictation (or per availability probe) and
 * reports canonical events. It never emits "superseded" (main decides that) and
 * ends every run with exactly one terminal event ("end" or "error"), unless it
 * is cancelled, which is silent.
 */
export class NativeDictationEngine implements DictationEngine {
	private child?: ChildProcessWithoutNullStreams;
	private emit?: (event: DictationEvent) => void;
	private timer?: ReturnType<typeof setTimeout>;
	private stopping = false;

	constructor(private readonly binary: string | undefined, private readonly launch = spawn) {}

	async availability(locale: string): Promise<DictationAvailability> {
		if (!this.binary) return { available: false, error: "unsupported" };
		if (!existsSync(this.binary) || !dictationLocale(locale)) return { available: false, error: "unavailable" };
		return new Promise((resolve) => {
			const probe = new NativeDictationEngine(this.binary, this.launch);
			probe.run("--probe", locale, (event) => {
				probe.cancel();
				resolve(event.type === "listening" ? { available: true } : { available: false, error: event.type === "error" ? event.code ?? "unavailable" : "unavailable" });
			}, 10_000);
		});
	}

	start(locale: string, emit: (event: DictationEvent) => void): void {
		this.run("--record", locale, emit, 120_000);
	}

	private run(mode: Mode, locale: string, emit: (event: DictationEvent) => void, timeout: number): void {
		if (this.child) { emit(dictationError("busy")); return; }
		if (!this.binary || !dictationLocale(locale)) { emit(dictationError("unavailable")); return; }
		this.emit = emit;
		this.stopping = false;
		let child: ChildProcessWithoutNullStreams;
		try {
			child = this.launch(this.binary, [mode, locale], { stdio: "pipe", windowsHide: true });
		} catch { this.finish(dictationError("unavailable")); return; }
		this.child = child;
		this.arm(timeout);
		let buffer = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (this.child !== child) return;
			buffer += chunk;
			if (buffer.length > 65_536) { this.finish(dictationError("failed")); return; }
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0 && this.child === child) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				let event: DictationEvent | undefined;
				try { event = parseNativeDictationEvent(JSON.parse(line)); } catch { event = undefined; }
				if (!event) { this.finish(dictationError("failed")); return; }
				if (event.type === "listening") {
					if (this.stopping) continue;
					if (mode === "--record") this.arm(70_000);
					this.emit?.(event);
				} else if (event.type === "finishing") {
					this.stopping = true;
					this.arm(30_000);
					this.emit?.(event);
				} else if (event.type === "text" || event.type === "levels") {
					if (mode !== "--record") { this.finish(dictationError("failed")); return; }
					if (event.type === "text" || !this.stopping) this.emit?.(event);
				} else if (event.type === "exit") {
					// A helper that reports its own cancellation ends silently.
					this.cancel();
				} else this.finish(event);
			}
		});
		child.stderr.resume();
		child.stdin.on("error", () => {
			if (this.child === child) this.finish(dictationError("failed"));
		});
		child.on("error", () => {
			if (this.child === child) this.finish(dictationError("unavailable"));
		});
		child.on("close", () => {
			if (this.child === child) this.finish(dictationError("failed"));
		});
	}

	stop(): void {
		if (!this.child || this.stopping) return;
		this.stopping = true;
		this.child.stdin.write("stop\n");
		this.arm(10_000);
	}

	cancel(): void {
		const child = this.child;
		this.child = undefined;
		this.emit = undefined;
		clearTimeout(this.timer);
		child?.kill();
	}

	private arm(timeout: number): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.finish(dictationError("timeout")), timeout);
	}

	private finish(event: DictationEvent): void {
		const emit = this.emit;
		this.cancel();
		emit?.(event);
	}
}
