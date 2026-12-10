import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DictationEvent, DictationMessage } from "../../shared/dictation";
import type { DictationTransport } from "../../shared/dictation-ipc";
import { useDictation } from "./useDictation";

function setup(props = { disabled: false, scope: "one", locale: "en" }) {
	const listeners = new Set<(event: DictationMessage) => void>();
	const transport: DictationTransport = {
		availability: vi.fn(async () => ({ available: true as const })),
		start: vi.fn(async () => true), stop: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined),
		onEvent: (callback) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
	};
	const insert = vi.fn();
	const partial = vi.fn();
	const finish = vi.fn();
	const view = renderHook((input) => useDictation({ ...input, onTranscript: insert, onPartialTranscript: partial, onTranscriptEnd: finish, bridge: transport }), { initialProps: props });
	const start = async () => {
		await waitFor(() => expect(view.result.current.availability.available).toBe(true));
		await act(() => view.result.current.start());
		return vi.mocked(transport.start).mock.calls.at(-1)![0];
	};
	const emit = (event: DictationEvent, run: number) => act(() => { for (const listener of [...listeners]) listener({ ...event, run }); });
	return { ...view, transport, insert, partial, finish, start, emit, listeners };
}

describe("composer dictation state (shared controller and transport)", () => {
	it("keeps streaming text and levels nonterminal and ignores other runs", async () => {
		const s = setup();
		const run = await s.start();
		s.emit({ type: "listening" }, run);
		s.emit({ type: "text", text: "first wording" }, run);
		s.emit({ type: "levels", values: [0.6, 0.8] }, run);
		s.emit({ type: "text", text: "wrong draft" }, run + 100);
		expect(s.result.current.phase).toBe("recording");
		expect(s.result.current.isActive()).toBe(true);
		expect(s.partial).toHaveBeenCalledExactlyOnceWith("first wording");
		expect(s.insert).not.toHaveBeenCalled();
		expect(s.finish).not.toHaveBeenCalled();
		s.emit({ type: "finishing" }, run);
		s.emit({ type: "text", text: "final revision" }, run);
		expect(s.result.current.phase).toBe("finishing");
		s.emit({ type: "end", text: "final revision" }, run);
		expect(s.insert).toHaveBeenCalledExactlyOnceWith("final revision");
		expect(s.finish).toHaveBeenCalledExactlyOnceWith(true);
	});

	it("passes the composer's language to main", async () => {
		const s = setup({ disabled: false, scope: "one", locale: "fr-FR" });
		await s.start();
		expect(s.transport.start).toHaveBeenLastCalledWith(expect.any(Number), "fr-FR");
		expect(s.transport.availability).toHaveBeenCalledWith("fr-FR");
	});

	it("waits for listening, stops once, inserts a final transcript once", async () => {
		const s = setup();
		const run = await s.start();
		expect(s.result.current.phase).toBe("starting");
		s.emit({ type: "listening" }, run);
		expect(s.result.current.phase).toBe("recording");
		await act(async () => { await s.result.current.stop(); await s.result.current.stop(); });
		expect(s.transport.stop).toHaveBeenCalledOnce();
		// Accepting the stop request does not show the microphone as closed.
		expect(s.result.current.phase).toBe("recording");
		s.emit({ type: "finishing" }, run);
		expect(s.result.current.phase).toBe("finishing");
		expect(s.result.current.active).toBe(true);
		expect(s.insert).not.toHaveBeenCalled();
		s.emit({ type: "end", text: "editable draft" }, run);
		s.emit({ type: "end", text: "duplicate" }, run);
		expect(s.insert).toHaveBeenCalledExactlyOnceWith("editable draft");
		expect(s.result.current.phase).toBe("idle");
	});

	it("cancels pending permission, ignores late results and permits retry", async () => {
		const s = setup();
		const run = await s.start();
		act(() => s.result.current.cancel());
		expect(s.transport.cancel).toHaveBeenCalledOnce();
		expect(s.finish).toHaveBeenCalledExactlyOnceWith(false);
		s.emit({ type: "listening" }, run);
		s.emit({ type: "end", text: "discard" }, run);
		expect(s.insert).not.toHaveBeenCalled();
		await s.start();
		expect(s.transport.start).toHaveBeenCalledTimes(2);
	});

	it("detaching keeps the words already streamed and does not insert twice", async () => {
		const s = setup();
		const run = await s.start();
		s.emit({ type: "listening" }, run);
		s.emit({ type: "text", text: "streamed so far" }, run);
		act(() => s.result.current.detach());
		expect(s.finish).toHaveBeenCalledExactlyOnceWith(true);
		expect(s.insert).not.toHaveBeenCalled();
		expect(s.transport.cancel).toHaveBeenCalledOnce();
	});

	it.each(["permission", "unavailable", "microphone", "busy", "timeout", "failed"] as const)("surfaces %s, removes the streamed draft and inserts nothing", async (code) => {
		const s = setup();
		const run = await s.start();
		s.emit({ type: "listening" }, run);
		s.emit({ type: "text", text: "partial" }, run);
		s.emit({ type: "error", message: "msg", code }, run);
		expect(s.result.current.error).toBe(code);
		expect(s.result.current.active).toBe(false);
		expect(s.insert).not.toHaveBeenCalled();
		expect(s.finish).toHaveBeenLastCalledWith(false);
	});

	it("keeps an error with no code readable as a failure", async () => {
		const s = setup();
		const run = await s.start();
		s.emit({ type: "error", message: "something" }, run);
		expect(s.result.current.error).toBe("failed");
	});

	it("keeps the words when another surface takes the microphone", async () => {
		const s = setup();
		const run = await s.start();
		s.emit({ type: "listening" }, run);
		s.emit({ type: "text", text: "so far" }, run);
		s.emit({ type: "superseded" }, run);
		expect(s.finish).toHaveBeenCalledExactlyOnceWith(true);
		expect(s.result.current.error).toBeUndefined();
		expect(s.result.current.active).toBe(false);
	});

	it.each(["disable", "scope", "locale", "unmount"])("discards recording on %s", async (kind) => {
		const s = setup();
		const run = await s.start();
		if (kind === "unmount") s.unmount();
		else s.rerender({ disabled: kind === "disable", scope: kind === "scope" ? "two" : "one", locale: kind === "locale" ? "fr" : "en" });
		s.emit({ type: "end", text: "wrong draft" }, run);
		expect(s.transport.cancel).toHaveBeenCalled();
		expect(s.insert).not.toHaveBeenCalled();
	});

	it("ends another composer's run when this one starts", async () => {
		const a = setup();
		const b = setup();
		const runA = await a.start();
		a.emit({ type: "listening" }, runA);
		await b.start();
		expect(a.finish).toHaveBeenCalledExactlyOnceWith(true);
		expect(a.result.current.active).toBe(false);
	});

	it("refreshes denied availability on focus without requesting access automatically", async () => {
		const s = setup();
		await waitFor(() => expect(s.result.current.availability.available).toBe(true));
		vi.mocked(s.transport.availability).mockResolvedValueOnce({ available: false, error: "permission" });
		act(() => window.dispatchEvent(new Event("focus")));
		await waitFor(() => expect(s.result.current.availability).toEqual({ available: false, error: "permission" }));
		await act(() => s.result.current.start());
		expect(s.transport.start).not.toHaveBeenCalled();
	});
});

it("ends quietly when main refuses the surface, and reports a failed start call without inserting text", async () => {
	const s = setup();
	await waitFor(() => expect(s.result.current.availability.available).toBe(true));
	vi.mocked(s.transport.start).mockResolvedValueOnce(false);
	await act(() => s.result.current.start());
	await waitFor(() => expect(s.result.current.active).toBe(false));
	expect(s.result.current.error).toBeUndefined();
	vi.mocked(s.transport.start).mockRejectedValueOnce(new Error("private transport details"));
	await act(() => s.result.current.start());
	await waitFor(() => expect(s.result.current.error).toBe("failed"));
	expect(s.result.current.active).toBe(false);
	expect(s.insert).not.toHaveBeenCalled();
});

it("cancels when the desktop document becomes hidden", async () => {
	const s = setup();
	const run = await s.start();
	const previous = Object.getOwnPropertyDescriptor(document, "hidden");
	Object.defineProperty(document, "hidden", { configurable: true, value: true });
	try { act(() => document.dispatchEvent(new Event("visibilitychange"))); }
	finally {
		if (previous) Object.defineProperty(document, "hidden", previous);
		else Reflect.deleteProperty(document, "hidden");
	}
	s.emit({ type: "end", text: "discard" }, run);
	expect(s.transport.cancel).toHaveBeenCalled();
	expect(s.insert).not.toHaveBeenCalled();
});
