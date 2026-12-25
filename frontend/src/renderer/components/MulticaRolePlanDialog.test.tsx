import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolePlanBridge, RolePlanDraftInput } from "../../shared/multica-role-plan-confirmation";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { MulticaRolePlanDialog } from "./MulticaRolePlanDialog";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../lib/api-client", () => ({ apiClient: { GET: api.get } }));

const LIMITS = { maxSteps: 6, maxConcurrentRuns: 3, freeRetries: 1, breakerFailures: 3, breakerWindowMinutes: 15 };
function fixture() {
	let listener: Parameters<RolePlanBridge["onResult"]>[0] = () => undefined;
	const bridge: RolePlanBridge = {
		roles: vi.fn(async () => ({ ok: true as const, roles: [{ role: "Designer", targetLabel: "Design agent" }, { role: "Builder", targetLabel: "Build squad" }] })),
		preview: vi.fn(async (draft: RolePlanDraftInput) => ({ ok: true as const, preview: {
			id: "preview", hash: "preview-hash", expiresAt: Date.now() + 120_000,
			title: draft.title, serverKey: "local", serverOrigin: "http://127.0.0.1:8080", workspaceId: "ws", limits: LIMITS,
			steps: draft.steps.map((s) => ({ ...s, targetType: "agent" as const, targetLabel: "Design agent" })),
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
	afterEach(() => useMulticaRoleRunsStore.setState({ enabled: false, loaded: false }));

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
});
