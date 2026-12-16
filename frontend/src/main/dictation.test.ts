// @vitest-environment node
import { EventEmitter } from "node:events";
import type { IpcMain, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { registerDictationIpc } from "./dictation";
import { DICTATION_ERROR_MESSAGES, type DictationEngine, type DictationEvent } from "../shared/dictation";

type FakeEngine = DictationEngine & { emit: (event: DictationEvent) => void; locale?: string };

function sender(id: number) {
	const frame = {};
	return Object.assign(new EventEmitter(), { id, mainFrame: frame, isDestroyed: () => false, send: vi.fn() });
}

function setup(options: { startThrows?: boolean } = {}) {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const engines: FakeEngine[] = [];
	const createEngine = () => {
		const engine: FakeEngine = {
			availability: vi.fn(async () => ({ available: true as const })),
			emit: () => undefined,
			start: vi.fn((locale: string, emit: (event: DictationEvent) => void) => {
				if (options.startThrows) throw new Error("native failure with /private/path");
				engine.locale = locale;
				engine.emit = emit;
			}),
			stop: vi.fn(),
			cancel: vi.fn(),
		};
		engines.push(engine);
		return engine;
	};
	const shell = sender(1);
	const annotation = sender(2);
	const stranger = sender(99);
	const dispose = registerDictationIpc({
		ipcMain: { handle: (channel: string, callback: (...args: unknown[]) => unknown) => { handlers.set(channel, callback); } } as unknown as Pick<IpcMain, "handle">,
		createEngine,
		// The chat composer in the shell's main frame, or an annotation page; nothing else.
		isAllowedSender: (candidate, frame) => (candidate === (shell as unknown as WebContents) && frame === shell.mainFrame) || candidate === (annotation as unknown as WebContents),
		defaultLocale: () => "en-GB",
	});
	const call = (who: ReturnType<typeof sender>, channel: string, ...args: unknown[]) =>
		handlers.get(channel)!({ sender: who as unknown as WebContents, senderFrame: who.mainFrame }, ...args);
	return { call, engines, shell, annotation, stranger, dispose, handlers };
}

describe("dictation IPC: one transport for the chat composer and the annotation composer", () => {
	it("starts a run, forwards run-tagged events, and ends the run on the final result", () => {
		const s = setup();
		expect(s.call(s.shell, "dictation:start", 5, "fr-FR")).toBe(true);
		expect(s.engines[0].locale).toBe("fr-FR");
		s.engines[0].emit({ type: "listening" });
		s.engines[0].emit({ type: "levels", values: [0.5] });
		s.engines[0].emit({ type: "text", text: "bonjour" });
		expect(s.engines[0].cancel).not.toHaveBeenCalled();
		s.call(s.shell, "dictation:stop");
		expect(s.engines[0].stop).toHaveBeenCalledOnce();
		s.engines[0].emit({ type: "finishing" });
		expect(s.shell.send).toHaveBeenLastCalledWith("dictation:event", { type: "finishing", run: 5 });
		s.engines[0].emit({ type: "end", text: "bonjour tout le monde" });
		expect(s.shell.send).toHaveBeenLastCalledWith("dictation:event", { type: "end", text: "bonjour tout le monde", run: 5 });
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		s.engines[0].emit({ type: "end", text: "late" });
		expect(s.shell.send).toHaveBeenCalledTimes(5);
		s.dispose();
	});

	it("falls back to the app's language when the surface sends none or an invalid tag", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 1);
		s.call(s.shell, "dictation:start", 2, "en; rm -rf");
		expect(s.engines.map((engine) => engine.locale)).toEqual(["en-GB", "en-GB"]);
		s.dispose();
	});

	it("tells a surface when another surface takes over, and drops its later events", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 10, "en-US");
		expect(s.call(s.annotation, "dictation:start", 3, "en-US")).toBe(true);
		expect(s.shell.send).toHaveBeenCalledExactlyOnceWith("dictation:event", { type: "superseded", run: 10 });
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		s.engines[0].emit({ type: "text", text: "from the replaced engine" });
		expect(s.shell.send).toHaveBeenCalledTimes(1);
		s.engines[1].emit({ type: "listening" });
		expect(s.annotation.send).toHaveBeenLastCalledWith("dictation:event", { type: "listening", run: 3 });
		s.dispose();
	});

	it("replaces a run within one surface silently (the renderer ends its own old run)", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 1);
		s.call(s.shell, "dictation:start", 2);
		expect(s.shell.send).not.toHaveBeenCalled();
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		s.dispose();
	});

	it("only the owner may stop or cancel, and a cancel is silent", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 1);
		s.call(s.annotation, "dictation:stop");
		s.call(s.annotation, "dictation:cancel");
		expect(s.engines[0].stop).not.toHaveBeenCalled();
		expect(s.engines[0].cancel).not.toHaveBeenCalled();
		s.call(s.shell, "dictation:cancel");
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		s.engines[0].emit({ type: "end", text: "discard" });
		expect(s.shell.send).not.toHaveBeenCalled();
		s.dispose();
	});

	it("forwards an engine error with its code and fixed wording, then releases the engine", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 4, "en-US");
		s.engines[0].emit({ type: "error", message: DICTATION_ERROR_MESSAGES.permission, code: "permission" });
		expect(s.shell.send).toHaveBeenLastCalledWith("dictation:event", { type: "error", message: DICTATION_ERROR_MESSAGES.permission, code: "permission", run: 4 });
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		expect(s.call(s.shell, "dictation:start", 5)).toBe(true);
		s.dispose();
	});

	it("reports an engine that throws on start as a failed run, without the raw error", () => {
		const s = setup({ startThrows: true });
		expect(s.call(s.shell, "dictation:start", 9)).toBe(true);
		expect(s.shell.send).toHaveBeenCalledExactlyOnceWith("dictation:event", { type: "error", message: DICTATION_ERROR_MESSAGES.failed, code: "failed", run: 9 });
		expect(JSON.stringify(s.shell.send.mock.calls)).not.toContain("/private/path");
		s.dispose();
	});

	it("refuses a surface that may not dictate, creating no engine and sending nothing", async () => {
		const s = setup();
		expect(s.call(s.stranger, "dictation:start", 1, "en")).toBe(false);
		expect(s.engines).toHaveLength(0);
		// The shell is trusted only for its main frame.
		expect(s.handlers.get("dictation:start")!({ sender: s.shell, senderFrame: {} }, 1, "en")).toBe(false);
		expect(await s.call(s.stranger, "dictation:availability", "en")).toEqual({ available: false, error: "unsupported" });
		expect(await s.call(s.shell, "dictation:availability", "not a locale")).toEqual({ available: false, error: "unavailable" });
		expect(await s.call(s.shell, "dictation:availability", "en-US")).toEqual({ available: true });
		s.dispose();
	});

	it("finishes capture on a lifecycle stop without cancelling the final result", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 1);
		s.engines[0].emit({ type: "listening" });
		s.dispose.stop();
		expect(s.engines[0].stop).toHaveBeenCalledOnce();
		expect(s.engines[0].cancel).not.toHaveBeenCalled();
		s.engines[0].emit({ type: "end", text: "kept after blur" });
		expect(s.shell.send).toHaveBeenLastCalledWith("dictation:event", { type: "end", text: "kept after blur", run: 1 });
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		s.dispose();
	});

	it.each(["destroyed", "render-process-gone"])("cancels on %s and removes its listeners", (name) => {
		const s = setup();
		s.call(s.annotation, "dictation:start", 1);
		s.annotation.emit(name);
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
		expect(s.annotation.listenerCount("did-start-navigation")).toBe(0);
		expect(s.annotation.listenerCount("destroyed")).toBe(0);
	});

	it("cancels on a main-frame navigation but not on a subframe's", () => {
		const s = setup();
		s.call(s.annotation, "dictation:start", 1);
		s.annotation.emit("did-start-navigation", {}, "https://example.test/frame", false, false);
		expect(s.engines[0].cancel).not.toHaveBeenCalled();
		s.annotation.emit("did-start-navigation", {}, "https://example.test/", false, true);
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
	});

	it("disposing cancels a running dictation", () => {
		const s = setup();
		s.call(s.shell, "dictation:start", 1);
		s.dispose();
		expect(s.engines[0].cancel).toHaveBeenCalledOnce();
	});
});
