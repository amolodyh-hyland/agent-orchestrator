import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { useDictationVisibility } from "./useDictationVisibility";

function Probe({ active, halt }: { active: boolean; halt: () => void }) {
	const form = useRef<HTMLFormElement>(null);
	useDictationVisibility(form, active, halt);
	return <form ref={form} data-testid="form" />;
}

describe("useDictationVisibility", () => {
	it.each([
		["hidden", (node: HTMLElement) => node.setAttribute("hidden", "")],
		["inert", (node: HTMLElement) => node.setAttribute("inert", "")],
		["aria-hidden", (node: HTMLElement) => node.setAttribute("aria-hidden", "true")],
		["display none", (node: HTMLElement) => { node.style.display = "none"; }],
	])("halts a running dictation when an ancestor becomes %s", async (_name, hide) => {
		const halt = vi.fn();
		const view = render(<div data-testid="wrap"><Probe active halt={halt} /></div>);
		expect(halt).not.toHaveBeenCalled();
		await act(async () => { hide(view.getByTestId("wrap")); await Promise.resolve(); });
		expect(halt).toHaveBeenCalled();
	});

	it("does nothing while dictation is idle", async () => {
		const halt = vi.fn();
		const view = render(<div data-testid="wrap"><Probe active={false} halt={halt} /></div>);
		await act(async () => { view.getByTestId("wrap").setAttribute("hidden", ""); await Promise.resolve(); });
		expect(halt).not.toHaveBeenCalled();
	});
});
