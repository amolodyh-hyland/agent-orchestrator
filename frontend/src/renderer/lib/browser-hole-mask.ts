import type { BrowserRect } from "../../main/browser-view-host";

// Keep the shell chrome clear over every visible native page, including concurrent session panes,
// in a translucent and in an opaque window alike.
const browserHoles = new Map<string, BrowserRect>();

export function publishBrowserHole(viewId: string, rect: BrowserRect | null): void {
	const root = document.documentElement;
	if (rect) browserHoles.set(viewId, rect);
	else browserHoles.delete(viewId);
	if (browserHoles.size) root.dataset.browserHole = "true";
	else delete root.dataset.browserHole;
	// One pane is cleared through the single-hole properties; several panes through the mask.
	if (browserHoles.size > 1) root.dataset.browserHoles = "multi";
	else delete root.dataset.browserHoles;
	const shell = document.querySelector<HTMLElement>(".app-shell-root");
	if (!shell) return;
	if (!browserHoles.size) {
		shell.style.removeProperty("--browser-hole-mask");
		return;
	}
	// The last visible view's rect feeds the chrome fill's single-hole properties.
	const last = [...browserHoles.values()].at(-1)!;
	shell.style.setProperty("--browser-hole-x", `${last.x}px`);
	shell.style.setProperty("--browser-hole-y", `${last.y}px`);
	shell.style.setProperty("--browser-hole-w", `${last.width}px`);
	shell.style.setProperty("--browser-hole-h", `${last.height}px`);
	// Union the hole layers first, then exclude that union from the full tint plate.
	// Non-inheriting storage on the shell keeps animated bounds from restyling the app.
	const holes = [...browserHoles.values()].map(({ x, y, width, height }) =>
		`linear-gradient(#000 0 0) ${x}px ${y}px / ${width}px ${height}px no-repeat add`);
	shell.style.setProperty("--browser-hole-mask", ["linear-gradient(#000 0 0) 0 0 / 100% 100% no-repeat exclude", ...holes].join(", "));
}
