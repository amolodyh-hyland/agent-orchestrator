import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolePlanBridge, RolePlanPreviewRequest, RolePlanView } from "../../shared/multica-role-plan-confirmation";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { MulticaRolePlanDialog } from "./MulticaRolePlanDialog";

const LIMITS = { maxSteps: 6, maxConcurrentRuns: 3, freeRetries: 1, breakerFailures: 3, breakerWindowMinutes: 15 };
const pausedPlan = (): RolePlanView => ({
	planId: "plan-1", projectId: "project", sessionId: "session", title: "Ship export", intentHash: "hash-1",
	state: "paused", pauseReason: "step_failed", parentIdentifier: "MUL-1", serverKey: "local", serverOrigin: "http://127.0.0.1:8080", workspaceId: "ws",
	limits: LIMITS,
	steps: [
		{ id: "design", stage: 1, role: "Designer", targetType: "agent", targetLabel: "Design agent", title: "Design it", brief: "Sketch.", state: "failed", identifier: "MUL-2", failureCode: "run_failed", replacedBy: "" },
		{ id: "build", stage: 2, role: "Builder", targetType: "squad", targetLabel: "Build squad", title: "Build it", brief: "Build.", state: "cancelled", identifier: "MUL-3", failureCode: "", replacedBy: "" },
	],
});

const stoppingPlan = (): RolePlanView => {
	const plan = pausedPlan();
	return { ...plan, planId: "plan-2", title: "Stop export", state: "stopping", pauseReason: "", steps: [{ ...plan.steps[1], state: "running", failureCode: "stop_unresolved" }] };
};

function fixture(plans: RolePlanView[] = []) {
	let listener: Parameters<RolePlanBridge["onResult"]>[0] = () => undefined;
	const bridge: RolePlanBridge = {
		list: vi.fn(async () => ({ ok: true as const, plans, roles: [{ role: "Designer", targetLabel: "Design agent" }, { role: "Builder", targetLabel: "Build squad" }] })),
		preview: vi.fn(async (request: RolePlanPreviewRequest) => {
			const steps = request.kind === "create" ? request.draft.steps : request.change.steps;
			return { ok: true as const, preview: {
				id: "preview", hash: "preview-hash", expiresAt: Date.now() + 120_000, kind: request.kind, planId: request.kind === "amend" ? request.change.planId : "",
				title: request.kind === "create" ? request.draft.title : "Ship export", serverKey: "local", serverOrigin: "http://127.0.0.1:8080", workspaceId: "ws",
				limits: LIMITS, limitsChanged: false,
				steps: steps.map((s) => ({ ...s, targetType: "agent" as const, targetLabel: "Design agent", change: "added" as const, replaces: "" })),
			} };
		}),
		cancelPreview: vi.fn(async () => undefined),
		onResult: vi.fn((next) => { listener = next; return () => undefined; }),
	};
	return { bridge, result: (value: Parameters<typeof listener>[0]) => listener(value) };
}

describe("role plan dialog", () => {
	beforeEach(() => useMulticaRoleRunsStore.setState({ enabled: true, loaded: true }));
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
		expect(f.bridge.preview).toHaveBeenCalledWith({ kind: "create", draft: {
			projectId: "project", sessionId: "session", title: "Ship export", description: "",
			steps: [{ id: "step-1", stage: 1, role: "Designer", title: "Design it", brief: "Sketch the states." }], limits: LIMITS,
		} });
		expect(screen.getByRole("region", { name: "Plan preview" })).toHaveTextContent("http://127.0.0.1:8080 (local) / ws");
		expect(confirm).toHaveAttribute("data-role-plan-preview-id", "preview");
		expect(confirm).toHaveAttribute("data-role-plan-preview-hash", "preview-hash");
		fireEvent.click(confirm);
		expect(f.bridge.preview).toHaveBeenCalledTimes(1);
		act(() => f.result({ key: "preview", result: { ok: true, plan: pausedPlan() } }));
		expect(screen.getByRole("status")).toHaveTextContent("Plan confirmed.");
		expect(screen.queryByRole("button", { name: "Confirm plan" })).not.toBeInTheDocument();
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

	it("offers resume, stop and resolve as trusted actions and drafts a replacement as a diff", async () => {
		const f = fixture([pausedPlan(), stoppingPlan()]);
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={f.bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		const plans = await screen.findByRole("region", { name: "Active plans" });
		expect(plans).toHaveTextContent("Paused because a step failed.");
		expect(within(plans).getByRole("button", { name: "Resume" })).toHaveAttribute("data-role-plan-action", "resume");
		expect(within(plans).getAllByRole("button", { name: "Stop" })[0]).toHaveAttribute("data-role-plan-id", "plan-1");
		expect(within(plans).getAllByRole("button", { name: "Resume" })).toHaveLength(1);
		const resolve = within(plans).getByRole("button", { name: "Mark resolved" });
		expect(resolve).toHaveAttribute("data-role-plan-id", "plan-2");
		expect(resolve).toHaveAttribute("data-role-plan-action", "resolve");
		expect(resolve).toHaveAttribute("data-role-plan-step-id", "build");
		expect(within(plans).getAllByRole("button", { name: "Change" })).toHaveLength(1);
		fireEvent.click(within(plans).getByRole("button", { name: "Change" }));
		fireEvent.click(within(screen.getByRole("group", { name: "Step 1" })).getByRole("button", { name: "Replace with a new step" }));
		fireEvent.click(screen.getByRole("button", { name: "Preview plan" }));
		await screen.findByRole("button", { name: "Confirm change" });
		expect(f.bridge.preview).toHaveBeenCalledWith({ kind: "amend", change: {
			planId: "plan-1", basedOn: "hash-1", limits: LIMITS, replaces: { design: "step-3" },
			steps: [
				{ id: "design", stage: 1, role: "Designer", title: "Design it", brief: "Sketch." },
				{ id: "step-3", stage: 1, role: "Designer", title: "Design it (second attempt)", brief: "Sketch." },
				{ id: "build", stage: 2, role: "Builder", title: "Build it", brief: "Build." },
			],
		} });
		act(() => f.result({ key: "action:plan-2:build", result: { ok: false, code: "step_not_unresolved" } }));
		expect(screen.getByText("That step no longer needs resolving.")).toHaveAttribute("role", "status");
	});
});
