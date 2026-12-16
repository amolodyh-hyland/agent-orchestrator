// @vitest-environment node
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { DICTATION_ERROR_MESSAGES } from "../shared/dictation";
import { NativeDictationEngine, dictationHelperPath, parseNativeDictationEvent } from "./dictation-engine";

function setup() {
	const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
	const launch = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
	const engine = new NativeDictationEngine(process.execPath, launch as unknown as typeof spawn);
	const emit = vi.fn();
	const line = (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n");
	return { child, launch, engine, emit, line };
}
const failure = (code: keyof typeof DICTATION_ERROR_MESSAGES) => ({ type: "error", message: DICTATION_ERROR_MESSAGES[code], code });

afterEach(() => vi.useRealTimers());

describe("native dictation engine (canonical events)", () => {
	it("probes without recording or microphone access", async () => {
		const s = setup();
		const available = s.engine.availability("en-US");
		expect(s.launch).toHaveBeenCalledWith(process.execPath, ["--probe", "en-US"], { stdio: "pipe", windowsHide: true });
		s.line({ type: "listening" });
		expect(await available).toEqual({ available: true });
		expect(s.child.kill).toHaveBeenCalledOnce();
	});

	it("starts the helper with the locale and streams listening, levels and text, then one end after stop", () => {
		const s = setup();
		s.engine.start("fr-FR", s.emit);
		expect(s.launch).toHaveBeenCalledWith(process.execPath, ["--record", "fr-FR"], { stdio: "pipe", windowsHide: true });
		s.line({ type: "listening" });
		s.line({ type: "levels", values: [0, 0.25, 1] });
		s.line({ type: "text", text: "bonjour" });
		expect(s.child.kill).not.toHaveBeenCalled();
		expect(s.emit.mock.calls.map(([event]) => event.type)).toEqual(["listening", "levels", "text"]);
		const write = vi.spyOn(s.child.stdin, "write");
		s.engine.stop();
		expect(write).toHaveBeenCalledWith("stop\n");
		s.line({ type: "finishing" });
		s.line({ type: "levels", values: [0.5] }); // Meter output after capture stops is dropped.
		s.line({ type: "listening" }); // A late readiness event cannot reopen capture.
		s.line({ type: "text", text: "bonjour révisé" });
		s.line({ type: "end", text: "bonjour révisé" });
		s.line({ type: "end", text: "late" });
		s.child.emit("close", 0);
		expect(s.emit.mock.calls.map(([event]) => event.type)).toEqual(["listening", "levels", "text", "finishing", "text", "end"]);
		expect(s.emit).toHaveBeenLastCalledWith({ type: "end", text: "bonjour révisé" });
		expect(s.child.kill).toHaveBeenCalledOnce();
	});

	it("assembles split UTF-8 protocol lines", () => {
		const s = setup();
		s.engine.start("ja", s.emit);
		s.child.stdout.write('{"type":"listen');
		s.child.stdout.write('ing"}\n');
		expect(s.emit).toHaveBeenCalledWith({ type: "listening" });
	});

	it("cancel kills capture and ignores all subsequent output", () => {
		const s = setup();
		s.engine.start("en", s.emit);
		s.engine.cancel();
		s.line({ type: "end", text: "discard" });
		expect(s.child.kill).toHaveBeenCalledOnce();
		expect(s.emit).not.toHaveBeenCalled();
	});

	it("reports an error with the engine's own wording and never a native diagnostic", () => {
		const s = setup();
		s.engine.start("en", s.emit);
		s.line({ type: "error", error: "permission", message: "private native diagnostic /Users/someone" });
		expect(s.emit).toHaveBeenCalledWith(failure("permission"));
		expect(JSON.stringify(s.emit.mock.calls)).not.toContain("private native diagnostic");
	});

	it.each([
		{ type: "levels", values: [2] },
		{ type: "levels", values: Array(1025).fill(0) },
		{ type: "text", text: "x".repeat(32_769) },
		{ type: "error", error: "not-a-code" },
	])("rejects malformed streaming payloads", (event) => {
		const s = setup();
		s.engine.start("en", s.emit);
		s.line(event);
		expect(s.emit).toHaveBeenCalledWith(failure("failed"));
		expect(s.child.kill).toHaveBeenCalledOnce();
	});

	it.each(["not json\n", '{"type":"unknown"}\n', "x".repeat(65_537)])("rejects invalid or oversized output", (output) => {
		const s = setup();
		s.engine.start("en", s.emit);
		s.child.stdout.write(output);
		expect(s.emit).toHaveBeenCalledWith(failure("failed"));
		expect(s.child.kill).toHaveBeenCalledOnce();
	});

	it("times out startup and finalization without leaking audio processes", () => {
		vi.useFakeTimers();
		const s = setup();
		s.engine.start("en", s.emit);
		vi.advanceTimersByTime(120_000);
		expect(s.emit).toHaveBeenCalledWith(failure("timeout"));
		const t = setup();
		t.engine.start("en", t.emit);
		t.line({ type: "listening" });
		t.engine.stop();
		vi.advanceTimersByTime(10_000);
		expect(t.emit).toHaveBeenCalledWith(failure("timeout"));
		expect(t.child.kill).toHaveBeenCalledOnce();
	});

	it("surfaces missing engines, a refused locale and process failures without raw error details", async () => {
		expect(await new NativeDictationEngine(undefined).availability("en")).toEqual({ available: false, error: "unsupported" });
		expect(await new NativeDictationEngine("/missing/ao-dictation").availability("en")).toEqual({ available: false, error: "unavailable" });
		const bad = setup();
		bad.engine.start("not a locale", bad.emit);
		expect(bad.emit).toHaveBeenCalledWith(failure("unavailable"));
		expect(bad.launch).not.toHaveBeenCalled();
		const s = setup();
		s.engine.start("en", s.emit);
		s.child.emit("error", new Error("private path"));
		expect(s.emit).toHaveBeenCalledWith(failure("unavailable"));
		expect(dictationHelperPath("linux", "/resources")).toBeUndefined();
		expect(dictationHelperPath("darwin", "/resources")).toBe("/resources/dictation-helper/Orchestrator.app/Contents/MacOS/Orchestrator");
	});

	it("reports a second start on a busy engine as busy", () => {
		const s = setup();
		s.engine.start("en", s.emit);
		const second = vi.fn();
		s.engine.start("en", second);
		expect(second).toHaveBeenCalledWith(failure("busy"));
	});
});

describe("Windows helper compatibility (static; real Windows is untested here)", () => {
	it("finds the Windows helper executable", () => {
		expect(dictationHelperPath("win32", "C:/resources")).toMatch(/dictation-helper[\\/]ao-dictation\.exe$/);
	});

	it.each([
		[{ type: "recording" }, { type: "listening" }],
		[{ type: "capture-stopped" }, { type: "finishing" }],
		[{ type: "result", text: "hello" }, { type: "end", text: "hello" }],
		[{ type: "result", text: "" }, { type: "end", text: "" }],
		[{ type: "error", error: "microphone" }, failure("microphone")],
		[{ type: "error", error: "permission" }, failure("permission")],
	])("normalizes the helper's first event names %j", (line, expected) => {
		expect(parseNativeDictationEvent(line)).toEqual(expected);
	});

	it("runs a whole Windows-protocol dictation as canonical events and ends once", () => {
		const s = setup();
		s.engine.start("en-US", s.emit);
		s.line({ type: "recording" });
		s.line({ type: "levels", values: [0.4] });
		s.engine.stop();
		s.line({ type: "capture-stopped" });
		s.line({ type: "result", text: "typed words" });
		s.line({ type: "result", text: "late" });
		expect(s.emit.mock.calls.map(([event]) => event)).toEqual([
			{ type: "listening" },
			{ type: "levels", values: [0.4] },
			{ type: "finishing" },
			{ type: "end", text: "typed words" },
		]);
		expect(s.child.kill).toHaveBeenCalledOnce();
	});

	it("treats the helper's own cancelled answer as a silent end, since only a cancel from here causes it", () => {
		const s = setup();
		s.engine.start("en", s.emit);
		s.line({ type: "recording" });
		s.line({ type: "cancelled" });
		expect(s.emit.mock.calls.map(([event]) => event.type)).toEqual(["listening"]);
		expect(s.child.kill).toHaveBeenCalledOnce();
	});
});
