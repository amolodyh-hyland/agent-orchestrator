import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { AgentAssetSourcesEditor } from "./AgentAssetSourcesEditor";

function setup(initial: string[] | null = null, browse?: () => Promise<string | null>, disabled = false) {
	const changed = vi.fn();
	function Editor() {
		const [value, setValue] = useState(initial);
		return <AgentAssetSourcesEditor project value={value} disabled={disabled} onBrowse={browse} onChange={(next) => { changed(next); setValue(next); }} />;
	}
	return { ...render(<Editor />), changed };
}

describe("project rules and skills sources", () => {
	it("adds, edits, selects and removes project overrides without changing defaults", async () => {
		const browse = vi.fn().mockResolvedValue("/synthetic/skills/.agents");
		const { changed } = setup(null, browse);
		expect(screen.getByRole("switch", { name: "Use global defaults" })).toBeChecked();
		fireEvent.change(screen.getByRole("textbox", { name: "New source directory" }), { target: { value: " /synthetic/rules/.claude " } });
		expect(changed).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Add source" }));
		expect(changed).toHaveBeenLastCalledWith(["/synthetic/rules/.claude"]);
		expect(screen.getByRole("switch")).not.toBeChecked();
		const first = screen.getByRole("textbox", { name: "Source directory 1" });
		fireEvent.change(first, { target: { value: "/synthetic/replacement/.claude" } });
		expect(changed).toHaveBeenCalledTimes(1);
		fireEvent.blur(first);
		expect(changed).toHaveBeenLastCalledWith(["/synthetic/replacement/.claude"]);
		fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
		await waitFor(() => expect(changed).toHaveBeenLastCalledWith(["/synthetic/replacement/.claude", "/synthetic/skills/.agents"]));
		fireEvent.click(screen.getByRole("button", { name: "Remove source 1" }));
		expect(changed).toHaveBeenLastCalledWith(["/synthetic/skills/.agents"]);
		fireEvent.click(screen.getByRole("button", { name: "Remove source 1" }));
		expect(changed).toHaveBeenLastCalledWith([]);
		expect(screen.getByText("No extra sources for this project.")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("switch"));
		expect(changed).toHaveBeenLastCalledWith(null);
		expect(screen.getByText(/saving does not confirm they were loaded/)).toBeInTheDocument();
		expect(screen.getByText(/Codex Terminal and other harnesses/)).toBeInTheDocument();
	});

	it("keeps picker cancellation and errors out of the saved list", async () => {
		const browse = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Synthetic folder is unreadable"));
		const { changed } = setup([], browse);
		fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Choose folder" })).toBeEnabled());
		expect(changed).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic folder is unreadable");
		expect(changed).not.toHaveBeenCalled();
	});

	it("does not attach a late folder selection after leaving the project", async () => {
		let finish!: (path: string) => void;
		const { changed, unmount } = setup([], () => new Promise((resolve) => { finish = resolve; }));
		fireEvent.click(screen.getByRole("button", { name: "Choose folder" }));
		expect(screen.getByRole("button", { name: "Add source" })).toBeDisabled();
		unmount();
		await act(async () => finish("/synthetic/previous-project/.claude"));
		expect(changed).not.toHaveBeenCalled();
	});

	it("disables edits and removals while the host or settings are unavailable", () => {
		setup(["/synthetic/.claude"], vi.fn(), true);
		expect(screen.getByRole("textbox", { name: "Source directory 1" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Remove source 1" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Choose folder" })).toBeDisabled();
	});

	it("retains the global newline editor", () => {
		const changed = vi.fn();
		render(<AgentAssetSourcesEditor value={[]} onChange={changed} />);
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "/synthetic/.claude\n/synthetic/.agents" } });
		expect(changed).toHaveBeenLastCalledWith(["/synthetic/.claude", "/synthetic/.agents"]);
		expect(screen.queryByRole("button", { name: "Add source" })).not.toBeInTheDocument();
	});
});
