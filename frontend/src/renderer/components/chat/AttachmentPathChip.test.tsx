import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { aoBridge } from "../../lib/bridge";
import { AttachmentPathChip, AttachmentPathMenu } from "./AttachmentPathChip";

afterEach(() => vi.restoreAllMocks());

const path = "/Users/me/Project Files/";

describe("attachment path chip", () => {
	it("offers edit-time removal while retaining the native path chip", async () => {
		const remove = vi.fn();
		render(<AttachmentPathChip path={path} folder onRemove={remove} />);
		await userEvent.click(screen.getByRole("button", { name: "Remove Project Files" }));
		expect(remove).toHaveBeenCalledOnce();
		expect(screen.getByRole("button", { name: path })).toHaveAttribute("title", path);
	});

	it.each([
		[path, "Project Files"],
		["C:\\Users\\me\\Project Files\\", "Project Files"],
		["\\\\server\\share\\folder\\", "folder"],
		["C:/work/src/file.ts", "file.ts"],
		["/", "/"],
	])("shows only the last segment of %s, preserving the full title", (value, label) => {
		render(<AttachmentPathChip path={value} />);
		expect(screen.getByRole("button", { name: value })).toHaveTextContent(label);
		expect(screen.getByRole("button")).toHaveAttribute("title", value);
	});

	it.each([["MacIntel", "Reveal in Finder"], ["Win32", "Show in File Explorer"]])("uses the native menu label on %s", async (platform, label) => {
		vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
		render(<AttachmentPathChip path={path} />);
		fireEvent.contextMenu(screen.getByRole("button"), { button: 2 });
		expect(await screen.findByRole("menuitem", { name: label })).toBeInTheDocument();
	});

	it("reveals the path through Electron IPC", async () => {
		const reveal = vi.spyOn(aoBridge.chatAttachment, "path").mockResolvedValue(path);
		render(<AttachmentPathChip path={path} folder />);
		fireEvent.contextMenu(screen.getByRole("button"), { button: 2 });
		await userEvent.click(await screen.findByRole("menuitem", { name: /Finder|File Explorer|file manager/ }));
		expect(reveal).toHaveBeenCalledWith({ path, action: "reveal", sessionId: undefined });
	});

	it("opens a file through the existing side-panel callback", async () => {
		const open = vi.fn();
		render(<AttachmentPathChip path={path} actions={{ onOpenFile: open }} />);
		fireEvent.contextMenu(screen.getByRole("button"), { button: 2 });
		await userEvent.click(await screen.findByRole("menuitem", { name: "Open in side panel" }));
		expect(open).toHaveBeenCalledWith(path);
	});

	it.each([false, true])("requests the actual Files side panel (folder: %s)", async (folder) => {
		useUiStore.setState({ workspaceFileOpenRequest: null });
		const openCenter = vi.fn();
		render(<AttachmentPathChip path={path} folder={folder} actions={{ sessionId: "ao-1", hostId: "host-a", remoteHost: true, onOpenFile: openCenter }} />);
		fireEvent.contextMenu(screen.getByRole("button"), { button: 2 });
		await userEvent.click(await screen.findByRole("menuitem", { name: "Open in side panel" }));
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ sessionId: "ao-1", hostId: "host-a", path, source: "panel", ...(folder ? { directory: true } : {}) });
		expect(openCenter).not.toHaveBeenCalled();
	});

	it.each([["ContextMenu", path], ["F10", "C:\\work\\Project Files\\"]])("opens the menu with %s and copies the full absolute path", async (key, target) => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue();
		render(<AttachmentPathChip path={target} folder />);
		const chip = screen.getByRole("button");
		chip.focus();
		fireEvent.keyDown(chip, { key, shiftKey: key === "F10" });
		await userEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));
		expect(copy).toHaveBeenCalledWith(target);
	});

	it("resolves a staged file against its local session before copying", async () => {
		const resolve = vi.spyOn(aoBridge.chatAttachment, "path").mockResolvedValue("/work/.ao/attachments/attachment-a.txt");
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue();
		const staged = ".ao/attachments/attachment-a.txt";
		render(<AttachmentPathChip path={staged} actions={{ sessionId: "ao-1" }} />);
		fireEvent.contextMenu(screen.getByRole("button"), { button: 2 });
		await userEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));
		expect(resolve).toHaveBeenCalledWith({ path: staged, sessionId: "ao-1", action: "resolve" });
		expect(copy).toHaveBeenCalledWith("/work/.ao/attachments/attachment-a.txt");
	});

	it("does not resolve a remote path on this machine", async () => {
		const resolve = vi.spyOn(aoBridge.chatAttachment, "path");
		resolve.mockClear();
		render(<AttachmentPathChip path=".ao/attachments/attachment-a.txt" actions={{ sessionId: "remote-1", remoteHost: true }} />);
		fireEvent.contextMenu(screen.getByRole("button"), { button: 2 });
		expect(await screen.findByRole("menuitem", { name: "Copy path" })).toHaveAttribute("aria-disabled", "true");
		expect(screen.queryByRole("menuitem", { name: /Finder|File Explorer|file manager/ })).toBeNull();
		expect(resolve).not.toHaveBeenCalled();
	});
});

describe("attachment path menu anchor for the keyboard", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
	/** The point the keyboard-opened menu is anchored at: the clientX/clientY of the contextmenu the handler dispatches. */
	function dispatchedMenuPoints(): Array<{ x: number; y: number }> {
		const points: Array<{ x: number; y: number }> = [];
		const record = (event: MouseEvent) => points.push({ x: event.clientX, y: event.clientY });
		document.addEventListener("contextmenu", record);
		cleanups.push(() => document.removeEventListener("contextmenu", record));
		return points;
	}
	const rect = (left: number, bottom: number) => ({ left, bottom, top: bottom - 20, right: left + 60, width: 60, height: 20, x: left, y: bottom - 20, toJSON: () => ({}) }) as DOMRect;

	it.each([["ContextMenu", false], ["F10", true]])("opens a marked display:contents wrapper's menu under its tile with %s, not at the viewport corner", async (key, shiftKey) => {
		const points = dispatchedMenuPoints();
		render(
			<AttachmentPathMenu path={path}>
				<span className="contents" data-menu-anchor="child" data-testid="wrapper">
					<button type="button" data-testid="tile">tile</button>
				</span>
			</AttachmentPathMenu>,
		);
		// A display:contents element has no box, so its rect is all zeros; the tile inside has the real one.
		vi.spyOn(screen.getByTestId("wrapper"), "getBoundingClientRect").mockReturnValue(rect(0, 0));
		vi.spyOn(screen.getByTestId("tile"), "getBoundingClientRect").mockReturnValue(rect(40, 90));
		const tile = screen.getByTestId("tile");
		tile.focus();
		fireEvent.keyDown(tile, { key, shiftKey });
		expect(points).toEqual([{ x: 40, y: 90 }]);
		expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeInTheDocument();
	});

	it.each([["ContextMenu", false], ["F10", true]])("still anchors an unmarked trigger on itself with %s", (key, shiftKey) => {
		const points = dispatchedMenuPoints();
		render(<AttachmentPathChip path={path} folder />);
		const chip = screen.getByRole("button");
		vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(rect(10, 20));
		chip.focus();
		fireEvent.keyDown(chip, { key, shiftKey });
		expect(points).toEqual([{ x: 10, y: 20 }]);
	});

	it("falls back to the marked wrapper itself when it has no child, without throwing", async () => {
		const points = dispatchedMenuPoints();
		render(
			<AttachmentPathMenu path={path}>
				<span data-menu-anchor="child" data-testid="wrapper" tabIndex={0} />
			</AttachmentPathMenu>,
		);
		const wrapper = screen.getByTestId("wrapper");
		vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(rect(5, 6));
		wrapper.focus();
		fireEvent.keyDown(wrapper, { key: "ContextMenu" });
		expect(points).toEqual([{ x: 5, y: 6 }]);
		expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeInTheDocument();
	});
});
