import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { TitlebarNav } from "./TitlebarNav";
import { TooltipProvider } from "./ui/tooltip";

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

type HistoryUpdate = { location: { state: { __TSR_index: number } }; action: { type: string } };

const { history, availability } = vi.hoisted(() => ({
	history: {
		back: vi.fn(),
		forward: vi.fn(),
		go: vi.fn(),
		location: { state: { __TSR_index: 0 } },
		subscribe: vi.fn((_listener: (update: HistoryUpdate) => void) => () => undefined),
	},
	availability: { canGoBack: false },
}));

vi.mock("@tanstack/react-router", () => ({
	useCanGoBack: () => availability.canGoBack,
	useNavigate: () => vi.fn(),
	useRouter: () => ({ history }),
}));

vi.mock("../lib/platform", () => ({
	isLinuxPlatform: () => false,
	isMacPlatform: () => true,
}));

describe("TitlebarNav", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		availability.canGoBack = false;
		useUiStore.setState({ isSidebarOpen: true });
	});

	it.each([false, true])("keeps the same header row with sidebar open=%s", (open) => {
		useUiStore.setState({ isSidebarOpen: open });
		const { container, rerender } = render(<TitlebarNav />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		expect(nav).toHaveAttribute("data-slot", "titlebar-nav");
		if (open) expect(nav).toContainElement(container.querySelector("[data-brand-label]"));
		expect(nav).toHaveClass("top-0", "h-traffic-light-clearance", "left-titlebar-cluster-left");
		rerender(<TooltipProvider><TitlebarNav isFullScreen /></TooltipProvider>);
		expect(nav).toHaveClass("top-0", "h-traffic-light-clearance", "left-titlebar-cluster-left-fullscreen");
		// The brand collapses to width 0 (inert, aria-hidden) while the sidebar is
		// shut; the history arrows stay in the row either way.
		const brand = container.querySelector('[data-slot="titlebar-brand"]');
		const history = container.querySelector('[data-slot="titlebar-history"]');
		expect(brand?.hasAttribute("aria-hidden")).toBe(!open);
		expect(history?.hasAttribute("aria-hidden")).toBe(false);
		expect(screen.getByRole("button", { name: "Go back" })).toBeDisabled();
	});

	it("puts V2 history and Home before the toggle in the traffic-light row", () => {
		const onHome = vi.fn();
		const { container } = render(<TitlebarNav onHome={onHome} />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		expect(nav).toHaveClass("left-titlebar-cluster-left", "h-traffic-light-clearance");
		const home = screen.getByRole("button", { name: "Go to home" });
		expect(within(nav).getAllByRole("button")).toEqual([
			screen.getByRole("button", { name: "Go back" }),
			screen.getByRole("button", { name: "Go forward" }),
			home,
			screen.getByRole("button", { name: "Collapse sidebar" }),
		]);
		expect(home).toHaveTextContent("Orchestrator");
		fireEvent.click(home);
		expect(onHome).toHaveBeenCalledOnce();

		fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
		expect(container.querySelector('[data-slot="titlebar-brand"]')).toHaveAttribute("inert");
		expect(screen.getByRole("button", { name: "Go back" })).toBeInTheDocument();
	});

	// Fork behaviour: macOS keeps back/forward beside the brand with the sidebar
	// open (upstream swaps them out). A sync that restores the swap must fail here.
	it.each([
		["v1", false],
		["v1", true],
		["v2", false],
		["v2", true],
	])("keeps history arrows visible and enabled on macOS with the %s sidebar open (fullscreen=%s)", (mode, isFullScreen) => {
		availability.canGoBack = true;
		const onHome = mode === "v2" ? vi.fn() : undefined;
		const { container, rerender } = render(<TitlebarNav isFullScreen={isFullScreen} onHome={onHome} />);
		expect(container.querySelector("[data-brand-label]")).toBeVisible();
		const group = container.querySelector('[data-slot="titlebar-history"]');
		expect(group).not.toHaveAttribute("aria-hidden");
		expect(group).not.toHaveAttribute("inert");
		expect(group).not.toHaveStyle({ width: "0px" });
		const back = screen.getByRole("button", { name: "Go back" });
		const forward = screen.getByRole("button", { name: "Go forward" });
		expect(back).toBeVisible();
		expect(forward).toBeVisible();
		expect(back).toBeEnabled();
		expect(forward).toBeDisabled();
		const update = history.subscribe.mock.calls[0][0];
		act(() => {
			update({ location: { state: { __TSR_index: 1 } }, action: { type: "PUSH" } });
			update({ location: { state: { __TSR_index: 0 } }, action: { type: "BACK" } });
		});
		expect(back).toBeEnabled();
		expect(forward).toBeEnabled();
		rerender(<TooltipProvider><TitlebarNav historyLocked isFullScreen={isFullScreen} onHome={onHome} /></TooltipProvider>);
		expect(back).toBeDisabled();
		expect(forward).toBeDisabled();
	});

	it("nudges the sidebar re-clamp when fullscreen or zoom moves the brand", () => {
		const onResize = vi.fn();
		window.addEventListener("resize", onResize);
		const { rerender } = render(<TitlebarNav />);
		expect(onResize).toHaveBeenCalledTimes(1);
		rerender(<TooltipProvider><TitlebarNav isFullScreen /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(2);
		rerender(<TooltipProvider><TitlebarNav zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(3);
		// No brand to fit while the sidebar is closed.
		useUiStore.setState({ isSidebarOpen: false });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(3);
		// The change while closed is fitted once the sidebar opens again.
		useUiStore.setState({ isSidebarOpen: true });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(4);
		// A plain toggle with nothing moved does not nudge.
		useUiStore.setState({ isSidebarOpen: false });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		useUiStore.setState({ isSidebarOpen: true });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(4);
		window.removeEventListener("resize", onResize);
	});

	it("enables Settings Back even on home without route history", () => {
		useUiStore.setState({ isSidebarOpen: false });
		const onBack = vi.fn();
		history.back.mockClear();
		const { rerender } = render(<TitlebarNav historyLocked onBack={onBack} />);
		const back = screen.getByRole("button", { name: "Go back" });
		expect(back).toBeEnabled();
		fireEvent.click(back);
		expect(onBack).toHaveBeenCalledTimes(1);
		expect(history.back).not.toHaveBeenCalled();
		rerender(<TooltipProvider><TitlebarNav historyLocked /></TooltipProvider>);
		expect(back).toBeDisabled();
	});
});
