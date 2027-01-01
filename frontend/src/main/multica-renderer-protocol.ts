import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Protocol } from "electron";
import { MULTICA_RENDERER_HOST, MULTICA_RENDERER_SCHEME } from "../shared/multica";

/**
 * Maps `ao-multica://renderer/<path>` to a file inside the built renderer
 * directory. Null for another host or scheme, a malformed URL, or a path that
 * resolves outside the directory.
 */
export function multicaRendererFile(requestUrl: string, rendererDir: string): string | null {
	let pathname: string;
	try {
		const url = new URL(requestUrl);
		if (url.protocol !== `${MULTICA_RENDERER_SCHEME}:` || url.host !== MULTICA_RENDERER_HOST) return null;
		pathname = decodeURIComponent(url.pathname);
	} catch {
		return null;
	}
	const root = path.resolve(rendererDir);
	const resolved = path.resolve(path.join(root, pathname));
	return resolved.startsWith(root + path.sep) ? resolved : null;
}

/**
 * Serves the built Multica renderer on the Multica view's own session. The
 * scheme is registered as privileged in main.ts; only this session handles it.
 * Replaces an earlier handler, since a partition outlives the view it served.
 */
export function installMulticaRendererProtocol(
	protocol: Pick<Protocol, "handle" | "unhandle" | "isProtocolHandled">,
	rendererDir: string,
	fetchFile: (fileUrl: string) => Promise<Response>,
): void {
	if (protocol.isProtocolHandled(MULTICA_RENDERER_SCHEME)) protocol.unhandle(MULTICA_RENDERER_SCHEME);
	protocol.handle(MULTICA_RENDERER_SCHEME, async (request) => {
		const file = multicaRendererFile(request.url, rendererDir);
		if (!file) return new Response("Not found", { status: 404 });
		try {
			return await fetchFile(pathToFileURL(file).href);
		} catch {
			return new Response("Not found", { status: 404 });
		}
	});
}
