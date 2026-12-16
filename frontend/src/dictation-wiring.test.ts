// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname);
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

function sources(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const full = path.join(directory, name);
		if (statSync(full).isDirectory()) return name === "node_modules" ? [] : sources(full);
		return /\.(ts|tsx)$/.test(name) && !name.endsWith("dictation-wiring.test.ts") ? [full] : [];
	});
}

// Chat composer and browser annotation composer share one dictation path:
// shared controller -> shared transport -> main's one IPC -> one native engine.
describe("dictation wiring: one protocol for the chat composer and the annotation composer", () => {
	it("gives the chat shell and the annotation overlay the same transport", () => {
		expect(read("preload.ts")).toContain("dictation: dictationIpc(ipcRenderer)");
		const annotate = read("annotate-preload.ts");
		expect(annotate).toContain('import { dictationIpc } from "./shared/dictation-ipc"');
		expect(annotate).toContain("createDictationController(dictationTransport");
		expect(annotate).toContain("dictation.start(navigator.language)");
		expect(annotate).toContain("runDictationMeter(dictationTransport.onEvent");
	});

	it("builds the chat hook on the shared controller, not a protocol of its own", () => {
		const hook = read("renderer/hooks/useDictation.ts");
		expect(hook).toContain("createDictationController(observed");
		expect(hook).toContain("keepOnError: false");
		expect(hook).not.toMatch(/crypto\.randomUUID|DICTATION_CHANNEL/);
	});

	it("registers exactly one dictation IPC in main, for the trusted shell and the annotation sender", () => {
		const main = read("main.ts");
		expect(main.match(/registerDictationIpc\(/g)).toHaveLength(1);
		expect(main.match(/from "\.\/main\/dictation"/g)).toHaveLength(1);
		expect(main).not.toContain("main/dictation-ipc");
		expect(main).toContain("isAnnotationDictationSender(sender)");
		expect(main).toContain("defaultLocale: () => app.getLocale()");
		expect(main).toContain('from "./main/dictation-engine"');
	});

	it("registers the canonical channels once and no other", () => {
		const ipc = read("main/dictation.ts");
		for (const channel of ["dictation:start", "dictation:stop", "dictation:cancel", "dictation:availability"]) {
			expect(ipc.match(new RegExp(`handle\\("${channel}"`, "g")), channel).toHaveLength(1);
		}
		expect(ipc.match(/ipcMain\.handle\(/g)).toHaveLength(4);
	});

	it("keeps the engine the only place helper output becomes an event, for macOS and Windows", () => {
		const engine = read("main/dictation-engine.ts");
		expect(engine).toContain('case "recording"');
		expect(engine).toContain('case "capture-stopped"');
		expect(engine).toContain('case "result"');
		expect(engine).toContain("ao-dictation.exe");
		expect(read("main/dictation.ts")).not.toContain("JSON.parse");
	});

	it("leaves no competing protocol, channel or module behind", () => {
		expect(existsSync(path.join(root, "main/dictation-ipc.ts"))).toBe(false);
		expect(existsSync(path.join(root, "renderer/components/chat/useDictation.ts"))).toBe(false);
		for (const file of sources(root)) {
			const text = readFileSync(file, "utf8");
			expect(text, file).not.toMatch(/DICTATION_CHANNEL|DICTATION_EVENT_CHANNEL|DictationBridge|DictationUpdate|parseDictationEvent/);
		}
	});
});
