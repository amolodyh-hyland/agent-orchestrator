import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolePlanBridge, RolePlanChangeInput, RolePlanDraftInput } from "../../shared/multica-role-plan-confirmation";
import { useRolePlanChangeStore } from "../stores/multica-role-plan-change-store";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { MulticaRolePlanChangeButton, MulticaRolePlanDialog } from "./MulticaRolePlanDialog";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../lib/api-client", () => ({ apiClient: { GET: api.get } }));

const LIMITS = { maxSteps: 6, maxConcurrentRuns: 3, freeRetries: 1, breakerFailures: 3, breakerWindowMinutes: 15 };
function fixture() {
	let listener: Parameters<RolePlanBridge["onResult"]>[0] = () => undefined;
	const bridge: RolePlanBridge = {
		roles: vi.fn(async () => ({ ok: true as const, roles: [{ role: "Designer", targetLabel: "Design agent" }, { role: "Builder", targetLabel: "Build squad" }] })),
		preview: vi.fn(async (draft: RolePlanDraftInput) => ({ ok: true as const, preview: {
			id: "preview", hash: "preview-hash", expiresAt: Date.now() + 120_000, kind: "create" as const, planId: "",
			title: draft.title, serverKey: "local", serverOrigin: "http://127.0.0.1:8080", workspaceId: "ws", limits: LIMITS, limitsChanged: false,
			steps: draft.steps.map((s) => ({ ...s, targetType: "agent" as const, targetLabel: "Design agent", change: "added" as const, replaces: "" })), ...(draft.mode ? { mode: draft.mode } : {}),
		} })),
		changeDraft: vi.fn(async (_projectId: string, _sessionId: string, planId: string) => ({ ok: true as const, draft: {
			planId, basedOn: "hash-1", title: "Ship export", limits: LIMITS, roles: [{ role: "Designer", targetLabel: "Design agent" }],
			steps: [
				{ id: "design", stage: 1, role: "Designer", title: "Design it", brief: "Sketch.", state: "failed", identifier: "MUL-2", targetLabel: "Design agent", locked: true, replaceable: true },
				{ id: "build", stage: 2, role: "Designer", title: "Build it", brief: "Build.", state: "pending", identifier: "", targetLabel: "Design agent", locked: false, replaceable: false },
			],
		} })),
		previewChange: vi.fn(async (change: RolePlanChangeInput) => ({ ok: true as const, preview: {
			id: "change", hash: "change-hash", expiresAt: Date.now() + 120_000, kind: "amend" as const, planId: change.planId,
			title: "Ship export", serverKey: "local", serverOrigin: "http://127.0.0.1:8080", workspaceId: "ws", limits: LIMITS, limitsChanged: false,
			steps: change.steps.map((s) => ({ ...s, targetType: "agent" as const, targetLabel: "Design agent", change: s.id === "design" ? "unchanged" as const : s.id === "build" ? "changed" as const : "added" as const,
				replaces: Object.entries(change.replaces).find(([, to]) => to === s.id)?.[0] ?? "" })),
		} })),
		cancelPreview: vi.fn(async () => undefined),
		onResult: vi.fn((next) => { listener = next; return () => undefined; }),
		onActionResult: vi.fn(() => () => undefined),
	};
	return { bridge, result: (value: Parameters<typeof listener>[0]) => listener(value) };
}

describe("role plan dialog", () => {
	beforeEach(() => {
		useMulticaRoleRunsStore.setState({ enabled: true, loaded: true });
		api.get.mockReset().mockResolvedValue({ data: { proposal: null, plans: [] } });
	});
	afterEach(() => { useMulticaRoleRunsStore.setState({ enabled: false, loaded: false }); useRolePlanChangeStore.setState({ target: null }); });

	it("stays hidden while role runs are off", () => {
		useMulticaRoleRunsStore.setState({ enabled: false });
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={fixture().bridge} />);
		expect(screen.queryByRole("button", { name: "Role plan" })).not.toBeInTheDocument();
	});

	it("previews the drafted plan and leaves confirmation to the trusted click", async () => {
		const f = fixture();
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Add step" })).toBeEnabled());
		fireEvent.change(screen.getByLabelText("Plan title"), { target: { value: "Ship export" } });
		fireEvent.click(screen.getByRole("button", { name: "Add step" }));
		const step = screen.getByRole("group", { name: "Step 1" });
		fireEvent.change(within(step).getByLabelText("Step title"), { target: { value: "Design it" } });
		fireEvent.change(within(step).getByLabelText("Brief"), { target: { value: "Sketch the states." } });
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		const confirm = await screen.findByRole("button", { name: "Confirm plan" });
		expect(f.bridge.roles).toHaveBeenCalledWith("project");
		expect(f.bridge.preview).toHaveBeenCalledWith({
			projectId: "project", sessionId: "session", title: "Ship export", description: "",
			steps: [{ id: "step-1", stage: 1, role: "Designer", title: "Design it", brief: "Sketch the states." }], limits: LIMITS,
		});
		expect(screen.getByRole("region", { name: "Plan preview" })).toHaveTextContent("http://127.0.0.1:8080 (local) / ws");
		expect(confirm).toHaveAttribute("data-role-plan-preview-id", "preview");
		expect(confirm).toHaveAttribute("data-role-plan-preview-hash", "preview-hash");
		fireEvent.click(confirm);
		expect(f.bridge.preview).toHaveBeenCalledTimes(1);
		act(() => f.result({ key: "preview", result: { ok: true, planId: "plan-1" } }));
		expect(screen.getByRole("status")).toHaveTextContent("Plan confirmed.");
		expect(screen.queryByRole("button", { name: "Confirm plan" })).not.toBeInTheDocument();
	});

	it("prefills an agent's pending proposal and still leaves confirmation to the trusted click", async () => {
		const f = fixture();
		const proposalLimits = { ...LIMITS, maxSteps: 4 };
		api.get.mockResolvedValue({ data: { plans: [], proposal: {
			projectId: "project", sessionId: "session", title: "Agent plan", description: "Why", proposedAt: "2026-12-25T00:00:00Z", limits: proposalLimits,
			steps: [{ id: "build", stage: 1, role: "Builder", title: "Build it", brief: "Do the work." }],
		} } });
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByLabelText("Plan title")).toHaveValue("Agent plan"));
		expect(api.get).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/multica-role-plans", expect.objectContaining({ params: { path: { sessionId: "session" } } }));
		expect(screen.getByText(/An agent proposed this plan/)).toBeInTheDocument();
		expect(f.bridge.preview).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		await screen.findByRole("button", { name: "Confirm plan" });
		expect(f.bridge.preview).toHaveBeenCalledWith({
			projectId: "project", sessionId: "session", title: "Agent plan", description: "Why",
			steps: [{ id: "build", stage: 1, role: "Builder", title: "Build it", brief: "Do the work." }], limits: proposalLimits,
		});
	});

	it("never prefills a proposal over a plan opened in change mode", async () => {
		const f = fixture();
		api.get.mockResolvedValue({ data: { plans: [], proposal: {
			projectId: "project", sessionId: "session", title: "Agent plan", proposedAt: "2026-12-25T00:00:00Z", limits: LIMITS,
			steps: [{ id: "build", stage: 1, role: "Builder", title: "Agent step", brief: "Do the work." }],
		} } });
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		act(() => useRolePlanChangeStore.getState().openChange({ projectId: "project", sessionId: "session", planId: "plan-1" }));
		await screen.findByRole("group", { name: "Step 1" });
		await waitFor(() => expect(api.get).toHaveBeenCalled());
		await act(async () => { await Promise.resolve(); });
		expect(screen.queryByText(/An agent proposed this plan/)).not.toBeInTheDocument();
		expect(screen.queryByDisplayValue("Agent step")).not.toBeInTheDocument();
	});

	it("cancels the preview when the draft changes", async () => {
		const f = fixture();
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Add step" })).toBeEnabled());
		fireEvent.click(screen.getByRole("button", { name: "Add step" }));
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		await screen.findByRole("button", { name: "Confirm plan" });
		fireEvent.change(screen.getByLabelText("Plan title"), { target: { value: "Edited" } });
		expect(f.bridge.cancelPreview).toHaveBeenCalledWith("preview");
		expect(screen.queryByRole("button", { name: "Confirm plan" })).not.toBeInTheDocument();
	});

	it("names a refused confirmation and lists no plans", async () => {
		const f = fixture();
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Add step" })).toBeEnabled());
		fireEvent.click(screen.getByRole("button", { name: "Add step" }));
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		await screen.findByRole("button", { name: "Confirm plan" });
		act(() => f.result({ key: "other-preview", result: { ok: false, code: "cancelled" } }));
		expect(screen.getByRole("button", { name: "Confirm plan" })).toBeInTheDocument();
		act(() => f.result({ key: "preview", result: { ok: false, code: "target_changed" } }));
		expect(screen.getByRole("status")).toHaveTextContent("The plan or a role's target changed. Preview again.");
		expect(screen.queryByRole("button", { name: /^(Stop|Resume|Mark resolved)$/ })).not.toBeInTheDocument();
	});

	it("drafts a hand-over to the mapped Chief of Staff as one step", async () => {
		const f = fixture();
		vi.mocked(f.bridge.roles).mockResolvedValue({ ok: true, roles: [{ role: "Designer", targetLabel: "Design agent" }, { role: "Chief", targetLabel: "Mika", chiefOfStaff: true }] });
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Add step" })).toBeEnabled());
		await userEvent.click(screen.getByRole("combobox", { name: "Plan type" }));
		await userEvent.click(await screen.findByRole("option", { name: "Hand to Chief of Staff" }));
		expect(screen.queryByRole("button", { name: "Add step" })).not.toBeInTheDocument();
		expect(screen.getByRole("combobox", { name: "Chief of Staff" })).toHaveTextContent("Chief");
		fireEvent.change(screen.getByLabelText("Objective title"), { target: { value: "Ship export" } });
		fireEvent.change(screen.getByLabelText("Objective"), { target: { value: "CSV and JSON." } });
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		expect(await screen.findByRole("button", { name: "Confirm hand-over" })).toHaveAttribute("data-role-plan-preview-id", "preview");
		expect(f.bridge.preview).toHaveBeenCalledWith({
			projectId: "project", sessionId: "session", title: "Ship export", description: "", mode: "handover",
			steps: [{ id: "handover", stage: 1, role: "Chief", title: "Ship export", brief: "CSV and JSON." }], limits: LIMITS,
		});
	});

	it("never prefills a late proposal over a hand-over draft", async () => {
		const f = fixture();
		vi.mocked(f.bridge.roles).mockResolvedValue({ ok: true, roles: [{ role: "Chief", targetLabel: "Mika", chiefOfStaff: true }] });
		let arrive: (value: unknown) => void = () => undefined;
		api.get.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await userEvent.click(await screen.findByRole("combobox", { name: "Plan type" }));
		await userEvent.click(await screen.findByRole("option", { name: "Hand to Chief of Staff" }));
		fireEvent.change(screen.getByLabelText("Objective title"), { target: { value: "Ship export" } });
		fireEvent.change(screen.getByLabelText("Objective"), { target: { value: "CSV and JSON." } });
		await act(async () => { arrive({ data: { plans: [], proposal: {
			projectId: "project", sessionId: "session", title: "Agent plan", proposedAt: "2026-12-25T00:00:00Z", limits: LIMITS,
			steps: [{ id: "build", stage: 1, role: "Builder", title: "Agent step", brief: "Do the work." }],
		} } }); });
		expect(screen.queryByText(/An agent proposed this plan/)).not.toBeInTheDocument();
		expect(screen.getByLabelText("Objective title")).toHaveValue("Ship export");
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		await screen.findByRole("button", { name: "Confirm hand-over" });
		expect(f.bridge.preview).toHaveBeenCalledWith({
			projectId: "project", sessionId: "session", title: "Ship export", description: "", mode: "handover",
			steps: [{ id: "handover", stage: 1, role: "Chief", title: "Ship export", brief: "CSV and JSON." }], limits: LIMITS,
		});
	});

	it("explains how to map a Chief of Staff when none is mapped", async () => {
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={fixture().bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Add step" })).toBeEnabled());
		await userEvent.click(screen.getByRole("combobox", { name: "Plan type" }));
		await userEvent.click(await screen.findByRole("option", { name: "Hand to Chief of Staff" }));
		expect(screen.getByRole("status")).toHaveTextContent("No role is mapped to the Chief of Staff.");
		expect(screen.getByRole("button", { name: "Preview plan" })).toBeDisabled();
	});

	it("opens a plan of its own session in change mode, replaces a failed step and confirms the diff by the trusted click", async () => {
		const f = fixture();
		render(<>
			<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />
			<MulticaRolePlanChangeButton projectId="project" sessionId="other" planId="plan-9" bridge={f.bridge} />
		</>);
		fireEvent.click(screen.getByRole("button", { name: "Change plan" }));
		expect(f.bridge.changeDraft).not.toHaveBeenCalled();
		act(() => useRolePlanChangeStore.getState().openChange({ projectId: "project", sessionId: "session", planId: "plan-1" }));
		const failed = await screen.findByRole("group", { name: "Step 1" });
		expect(f.bridge.changeDraft).toHaveBeenCalledWith("project", "session", "plan-1");
		expect(within(failed).getByText("Failed")).toBeInTheDocument();
		expect(within(failed).getByText("MUL-2")).toBeInTheDocument();
		expect(within(failed).queryByLabelText("Brief")).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Plan title")).not.toBeInTheDocument();
		fireEvent.click(within(failed).getByRole("button", { name: "Replace with a new step" }));
		expect(within(failed).queryByRole("button", { name: "Replace with a new step" })).not.toBeInTheDocument();
		expect(within(screen.getByRole("group", { name: "Step 2" })).getByLabelText("Step title")).toHaveValue("Design it (second attempt)");
		fireEvent.change(within(screen.getByRole("group", { name: "Step 3" })).getByLabelText("Brief"), { target: { value: "Build the new design." } });
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		const confirm = await screen.findByRole("button", { name: "Confirm change" });
		expect(f.bridge.preview).not.toHaveBeenCalled();
		expect(f.bridge.previewChange).toHaveBeenCalledWith({
			planId: "plan-1", basedOn: "hash-1", limits: LIMITS, replaces: { design: "step-3" },
			steps: [
				{ id: "design", stage: 1, role: "Designer", title: "Design it", brief: "Sketch." },
				{ id: "step-3", stage: 1, role: "Designer", title: "Design it (second attempt)", brief: "Sketch." },
				{ id: "build", stage: 2, role: "Designer", title: "Build it", brief: "Build the new design." },
			],
		});
		const preview = screen.getByRole("region", { name: "Plan preview" });
		expect(within(preview).getByText("Replaces design")).toBeInTheDocument();
		expect(within(preview).getByText("Added")).toBeInTheDocument();
		expect(within(preview).getByText("Changed")).toBeInTheDocument();
		expect(confirm).toHaveAttribute("data-role-plan-preview-id", "change");
		expect(confirm).toHaveAttribute("data-role-plan-preview-hash", "change-hash");
		act(() => f.result({ key: "change", result: { ok: true, planId: "plan-1" } }));
		expect(screen.getByRole("status")).toHaveTextContent("Plan changed.");
		expect(screen.getByLabelText("Plan title")).toBeInTheDocument();
	});

	it("drops a replacement when it is removed and leaves change mode on discard", async () => {
		const f = fixture();
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		act(() => useRolePlanChangeStore.getState().openChange({ projectId: "project", sessionId: "session", planId: "plan-1" }));
		const failed = await screen.findByRole("group", { name: "Step 1" });
		fireEvent.click(within(failed).getByRole("button", { name: "Replace with a new step" }));
		fireEvent.click(within(screen.getByRole("group", { name: "Step 2" })).getByRole("button", { name: "Remove step" }));
		expect(within(failed).getByRole("button", { name: "Replace with a new step" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		await screen.findByRole("button", { name: "Confirm change" });
		expect(f.bridge.previewChange).toHaveBeenCalledWith(expect.objectContaining({ replaces: {} }));
		fireEvent.click(screen.getByRole("button", { name: "Discard change" }));
		expect(f.bridge.cancelPreview).toHaveBeenCalledWith("change");
		expect(screen.getByLabelText("Plan title")).toBeInTheDocument();
	});

	it("names a plan that can no longer be changed", async () => {
		const f = fixture();
		vi.mocked(f.bridge.changeDraft).mockResolvedValueOnce({ ok: false, code: "plan_not_amendable" });
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		act(() => useRolePlanChangeStore.getState().openChange({ projectId: "project", sessionId: "session", planId: "plan-1" }));
		expect(await screen.findByText("This plan can no longer be changed.")).toHaveAttribute("role", "status");
	});
});
