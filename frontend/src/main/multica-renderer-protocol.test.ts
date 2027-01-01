import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { installMulticaRendererProtocol, multicaRendererFile } from "./multica-renderer-protocol";

const DIR = path.join(path.sep, "app", "multica-desktop", "renderer");

describe("multicaRendererFile", () => {
	it("maps the renderer entry and its assets into the renderer directory", () => {
		expect(multicaRendererFile("ao-multica://renderer/index.html", DIR)).toBe(path.join(DIR, "index.html"));
		expect(multicaRendererFile("ao-multica://renderer/assets/index-abc.js?v=1#x", DIR)).toBe(path.join(DIR, "assets", "index-abc.js"));
	});

	it.each([
		"ao-multica://renderer/..%2F..%2Fpreload%2Findex.js",
		"ao-multica://renderer/",
		"ao-multica://renderer/%E0%A4%A",
		"ao-multica://other/index.html",
		"app://renderer/index.html",
		"file:///app/multica-desktop/renderer/index.html",
		"not a url",
	])("refuses %s", (url) => {
		expect(multicaRendererFile(url, DIR)).toBeNull();
	});

	it("keeps dot segments the URL parser resolves inside the renderer directory", () => {
		expect(multicaRendererFile("ao-multica://renderer/../preload/index.js", DIR)).toBe(path.join(DIR, "preload", "index.js"));
		expect(multicaRendererFile("ao-multica://renderer/%2e%2e/%2e%2e/etc/passwd", DIR)).toBe(path.join(DIR, "etc", "passwd"));
	});

	it("refuses a sibling directory that shares the renderer directory's prefix", () => {
		expect(multicaRendererFile("ao-multica://renderer/..%2Frenderer-other%2Fx.js", DIR)).toBeNull();
	});
});

describe("installMulticaRendererProtocol", () => {
	function fakeProtocol() {
		const handlers = new Map<string, (request: Request) => Promise<Response>>();
		return {
			handlers,
			handle: vi.fn((scheme: string, handler: (request: Request) => Promise<Response>) => void handlers.set(scheme, handler)),
			unhandle: vi.fn((scheme: string) => void handlers.delete(scheme)),
			isProtocolHandled: vi.fn((scheme: string) => handlers.has(scheme)),
		};
	}

	it("reads files inside the directory and answers 404 for anything else or an unreadable file", async () => {
		const protocol = fakeProtocol();
		const fetchFile = vi.fn(async (fileUrl: string) => {
			if (fileUrl.endsWith("missing.js")) throw new Error("ENOENT");
			return new Response(fileUrl);
		});
		installMulticaRendererProtocol(protocol, DIR, fetchFile);
		const handler = protocol.handlers.get("ao-multica")!;

		expect(await (await handler(new Request("ao-multica://renderer/index.html"))).text()).toBe("file:///app/multica-desktop/renderer/index.html");
		expect((await handler(new Request("ao-multica://renderer/..%2F..%2Fsecret"))).status).toBe(404);
		expect((await handler(new Request("ao-multica://renderer/missing.js"))).status).toBe(404);
		expect(fetchFile).toHaveBeenCalledTimes(2);
	});

	it("replaces the handler a previous view left on the same session", () => {
		const protocol = fakeProtocol();
		installMulticaRendererProtocol(protocol, DIR, vi.fn());
		installMulticaRendererProtocol(protocol, DIR, vi.fn());

		expect(protocol.unhandle).toHaveBeenCalledExactlyOnceWith("ao-multica");
		expect(protocol.handle).toHaveBeenCalledTimes(2);
	});
});
