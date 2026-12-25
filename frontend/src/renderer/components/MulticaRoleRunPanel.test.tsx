import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_AWARENESS_STATE } from "../../shared/multica-awareness";
import type { RolePlanActionResult } from "../../shared/multica-role-plan-confirmation";
import type { RolePlanChangedEvent, RolePlanView, RolePlanViewBridge, RolePlanViewState } from "../../shared/multica-role-plan-view";
import { awarenessRun, awarenessState } from "../test/multica-awareness-fixtures";
import { useMulticaAwarenessStore } from "../stores/multica-awareness-store";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { useRolePlanChangeStore } from "../stores/multica-role-plan-change-store";
import { MulticaRoleRunPanel } from "./MulticaRoleRunPanel";

function plan(state: RolePlanViewState, overrides: Partial<RolePlanView> = {}): RolePlanView {
	return {
		planId: `plan-${state}`, version: 4, title: `Ship the ${state} board`, state, pauseReason: "", confirmedAt: new Date(Date.now() - 600_000).toISOString(),
		serverKey: "cloud", workspaceId: "w1", parent: { issueId: "p1", identifier: "MUL-10" },
		steps: [
			{ id: "design", stage: 1, role: "UX designer", targetType: "agent", targetLabel: "Designer", title: "Design the board", state: "succeeded", issueId: "i1", identifier: "MUL-1", failureCode: "", retries: 0, startedAt: new Date(Date.now() - 300_000).toISOString() },
			{ id: "research", stage: 1, role: "Researcher", targetType: "squad", targetLabel: "Scouts", title: "Research the users", state: "failed", issueId: "i2", identifier: "MUL-2", failureCode: "run_failed", retries: 2, startedAt: new Date(Date.now() - 200_000).toISOString() },
			{ id: "build", stage: 2, role: "Developer", targetType: "agent", targetLabel: "Builder", title: "Build the board", state: "pending", issueId: "", identifier: "", failureCode: "", retries: 0, startedAt: "" },
		],
		...overrides,
	};
}

function bridge(plans: RolePlanView[]) {
	let listener: ((event: RolePlanChangedEvent) => void) | null = null;
	const value = {
		status: vi.fn(async () => ({ ok: true as const, plans })),
		onChanged: vi.fn((next: (event: RolePlanChangedEvent) => void) => { listener = next; return () => { listener = null; }; }),
	} satisfies RolePlanViewBridge;
	return { value, emit: (event: RolePlanChangedEvent) => listener?.(event) };
}

async function openPanel(source: RolePlanViewBridge) {
	render(<MulticaRoleRunPanel projectId="project-1" sessionId="session-1" bridge={source} />);
	await userEvent.click(screen.getByRole("button", { name: "Role runs" }));
	return screen.findByTestId("multica-role-run-panel");
}

describe("MulticaRoleRunPanel", () => {
	let original: unknown;
	beforeEach(() => {
		original = window.ao!.multicaAwareness;
		window.ao!.multicaAwareness = { ...window.ao!.multicaAwareness, getState: async () => useMulticaAwarenessStore.getState().state } as never;
		useMulticaRoleRunsStore.setState({ enabled: true, loaded: true });
		useMulticaAwarenessStore.setState({ state: awarenessState({ runs: [awarenessRun({ issueId: "i1", status: "completed", endedAt: new Date().toISOString() })] }) });
	});
	afterEach(() => {
		window.ao!.multicaAwareness = original as never;
		useMulticaRoleRunsStore.setState({ enabled: false, loaded: false });
		useMulticaAwarenessStore.setState({ state: EMPTY_AWARENESS_STATE });
	});

	it("is hidden while Multica role runs is off and every plan has finished", async () => {
		useMulticaRoleRunsStore.setState({ enabled: false, loaded: true });
		const source = bridge([plan("stopped"), plan("completed")]);
		const { container } = render(<MulticaRoleRunPanel projectId="project-1" sessionId="session-1" bridge={source.value} />);
		await waitFor(() => expect(source.value.status).toHaveBeenCalledWith("project-1", "session-1"));
		expect(container).toBeEmptyDOMElement();
	});

	it("still offers stop and resolve, but not resume, while Multica role runs is off", async () => {
		useMulticaRoleRunsStore.setState({ enabled: false, loaded: true });
		const stopping = plan("stopping");
		stopping.steps[1] = { ...stopping.steps[1], state: "running", failureCode: "stop_unresolved" };
		render(<MulticaRoleRunPanel projectId="project-1" sessionId="session-1" bridge={bridge([plan("paused"), stopping]).value} />);
		await userEvent.click(await screen.findByRole("button", { name: "Role runs" }));
		const panel = await screen.findByTestId("multica-role-run-panel");
		expect(within(panel).getByTestId("multica-role-run-off")).toBeInTheDocument();
		const paused = await within(panel).findByRole("region", { name: "Ship the paused board" });
		expect([...paused.querySelectorAll("[data-role-plan-action]")].map((button) => button.getAttribute("data-role-plan-action"))).toEqual(["stop"]);
		expect(within(panel).queryByRole("button", { name: "Change plan" })).not.toBeInTheDocument();
		const resolve = within(within(panel).getByRole("region", { name: "Ship the stopping board" })).getByRole("button", { name: "Mark resolved" });
		expect(resolve).toHaveAttribute("data-role-plan-step-id", "research");
	});

	it("shows stages then steps with state, target, family run state, issue link and failure", async () => {
		const source = bridge([plan("running")]);
		const panel = await openPanel(source.value);
		expect(source.value.status).toHaveBeenCalledWith("project-1", "session-1");
		const section = await within(panel).findByRole("region", { name: "Ship the running board" });
		expect(within(section).getByRole("heading", { name: "Stage 1" })).toBeInTheDocument();
		expect(within(section).getByRole("heading", { name: "Stage 2" })).toBeInTheDocument();
		const rows = within(section).getAllByRole("listitem");
		expect(rows.map((row) => row.getAttribute("data-step-state"))).toEqual(["succeeded", "failed", "pending"]);
		expect(rows[0]).toHaveTextContent("Done");
		expect(rows[0]).toHaveTextContent("UX designer · Agent Designer");
		expect(rows[0]).toHaveTextContent("Run: Finished");
		expect(within(rows[0]).getByRole("button", { name: "Open MUL-1 in Multica" })).toBeInTheDocument();
		expect(rows[1]).toHaveTextContent("Researcher · Squad Scouts");
		expect(rows[1]).toHaveTextContent("Retries: 2");
		expect(rows[1]).toHaveTextContent("run_failed");
		expect(rows[2]).toHaveTextContent("Waiting");
		expect(within(rows[2]).queryByRole("button")).toBeNull();
	});

	it.each([
		["running", ["stop"]],
		["paused", ["resume", "stop"]],
		["stopping", []],
		["stopped", []],
		["completed", []],
	] as const)("renders a %s plan with its trusted-click actions", async (state, actions) => {
		const panel = await openPanel(bridge([plan(state, { pauseReason: state === "paused" ? "breaker" : "" })]).value);
		const section = await within(panel).findByRole("region", { name: `Ship the ${state} board` });
		expect(section).toHaveAttribute("data-plan-state", state);
		const buttons = [...section.querySelectorAll("[data-role-plan-action]")];
		expect(buttons.map((button) => button.getAttribute("data-role-plan-action"))).toEqual(actions);
		for (const button of buttons) {
			expect(button).toHaveAttribute("data-role-plan-id", `plan-${state}`);
			expect(button).toHaveAttribute("data-role-plan-version", "4");
		}
		const change = within(section).queryByRole("button", { name: "Change plan" });
		if (state === "running" || state === "paused") {
			expect(change).not.toBeNull();
			await userEvent.click(change!);
			expect(useRolePlanChangeStore.getState().target).toEqual({ projectId: "project-1", sessionId: "session-1", planId: `plan-${state}` });
			act(() => useRolePlanChangeStore.getState().clear());
		} else {
			expect(change).toBeNull();
		}
		if (state === "paused") expect(section).toHaveTextContent("Paused after repeated failed runs.");
		if (state === "stopping") expect(section).toHaveTextContent("Running steps are being cancelled in Multica.");
	});

	it("offers resolve only for an unresolved step of a stopping plan", async () => {
		const stopping = plan("stopping");
		stopping.steps[1] = { ...stopping.steps[1], state: "running", failureCode: "stop_unresolved" };
		const panel = await openPanel(bridge([stopping, { ...plan("running", { planId: "other" }), steps: [{ ...stopping.steps[1] }] }]).value);
		const resolve = await within(panel).findAllByRole("button", { name: "Mark resolved" });
		expect(resolve).toHaveLength(1);
		expect(resolve[0]).toHaveAttribute("data-role-plan-action", "resolve");
		expect(resolve[0]).toHaveAttribute("data-role-plan-step-id", "research");
		expect(resolve[0]).toHaveAttribute("data-role-plan-version", "4");
	});

	it("lets the user steer a running hand-over through a reviewed comment and a trusted click", async () => {
		let emit: (value: RolePlanActionResult) => void = () => undefined;
		const handover = plan("running", { handover: true, steps: [{ ...plan("running").steps[0], id: "handover", role: "Chief", targetLabel: "Mika", state: "running" }] });
		const source = {
			...bridge([handover, { ...handover, planId: "done", title: "Finished", state: "completed" }]).value,
			steerPreview: vi.fn(async () => ({ ok: true as const, id: "steer-1" })),
			onActionResult: vi.fn((listener: (value: RolePlanActionResult) => void) => { emit = listener; return () => undefined; }),
		};
		const panel = await openPanel(source);
		const section = await within(panel).findByRole("region", { name: "Ship the running board" });
		expect(section).toHaveTextContent("Handed to the Chief of Staff");
		expect(within(section).queryByRole("button", { name: "Change plan" })).toBeNull();
		expect(within(within(panel).getByRole("region", { name: "Finished" })).queryByTestId("multica-role-run-steer")).toBeNull();
		await userEvent.type(within(section).getByLabelText("Comment for Mika"), "Ship CSV first.");
		await userEvent.click(within(section).getByRole("button", { name: "Review comment" }));
		expect(source.steerPreview).toHaveBeenCalledWith("plan-running", "Ship CSV first.");
		const post = await within(section).findByRole("button", { name: "Post comment" });
		expect(post).toHaveAttribute("data-role-plan-action", "steer");
		expect(post).toHaveAttribute("data-role-plan-steer-id", "steer-1");
		expect(post).toHaveAttribute("data-role-plan-version", "4");
		act(() => emit({ planId: "plan-running", action: "steer", result: { ok: true } }));
		expect(within(section).getByLabelText("Comment for Mika")).toHaveValue("");
		expect(within(section).getByRole("button", { name: "Review comment" })).toBeDisabled();
		act(() => useMulticaRoleRunsStore.setState({ enabled: false, loaded: true }));
		expect(await screen.findByTestId("multica-role-run-off")).toBeInTheDocument();
		expect(screen.queryByTestId("multica-role-run-steer")).toBeNull();
	});

	it("shows an empty state", async () => {
		const panel = await openPanel(bridge([]).value);
		expect(await within(panel).findByText("No role runs for this session yet.")).toBeInTheDocument();
	});

	it("cautions when Multica is not live", async () => {
		useMulticaAwarenessStore.setState({ state: EMPTY_AWARENESS_STATE });
		const panel = await openPanel(bridge([plan("running")]).value);
		expect(await within(panel).findByTestId("multica-role-run-not-live")).toBeInTheDocument();
	});

	it("shows an error when loading fails", async () => {
		const panel = await openPanel({ status: vi.fn(async () => ({ ok: false as const, code: "journal_unavailable" })), onChanged: () => () => undefined });
		expect(await within(panel).findByRole("alert")).toHaveTextContent("Couldn't load the role runs for this session.");
	});

	it("retries a failed load", async () => {
		const status = vi.fn(async () => ({ ok: false as const, code: "journal_unavailable" }));
		const panel = await openPanel({ status, onChanged: () => () => undefined });
		const alert = await within(panel).findByRole("alert");
		status.mockResolvedValueOnce({ ok: true, plans: [plan("running")] } as never);
		await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		expect(await within(panel).findByRole("region", { name: "Ship the running board" })).toBeInTheDocument();
		expect(within(panel).queryByRole("alert")).toBeNull();
	});

	it("reloads when this session's plans change and ignores other sessions", async () => {
		const source = bridge([plan("running")]);
		await openPanel(source.value);
		await waitFor(() => expect(source.value.status).toHaveBeenCalledTimes(1));
		source.emit({ projectId: "project-1", sessionId: "other" });
		source.emit({ projectId: "project-1", sessionId: "session-1" });
		await waitFor(() => expect(source.value.status).toHaveBeenCalledTimes(2));
	});

	it("shows a failed action on its plan, but not a dismissed confirmation", async () => {
		let emit: (value: RolePlanActionResult) => void = () => undefined;
		const source = { ...bridge([plan("running"), plan("paused")]).value, onActionResult: vi.fn((listener: (value: RolePlanActionResult) => void) => { emit = listener; return () => undefined; }) };
		const panel = await openPanel(source);
		const running = await within(panel).findByRole("region", { name: "Ship the running board" });
		const paused = within(panel).getByRole("region", { name: "Ship the paused board" });
		act(() => emit({ planId: "plan-running", action: "stop", result: { ok: false, code: "cancelled" } }));
		expect(within(running).queryByRole("alert")).toBeNull();
		act(() => emit({ planId: "plan-running", action: "stop", result: { ok: false, code: "plan_changed" } }));
		expect(within(running).getByRole("alert")).toHaveTextContent("The plan changed. Check it and try again.");
		expect(within(paused).queryByRole("alert")).toBeNull();
		act(() => emit({ planId: "plan-running", action: "stop", result: { ok: true } }));
		expect(within(running).queryByRole("alert")).toBeNull();
	});
});
