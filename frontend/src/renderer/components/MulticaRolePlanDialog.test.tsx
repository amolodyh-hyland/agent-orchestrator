import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolePlanBridge, RolePlanDraftInput } from "../../shared/multica-role-plan-confirmation";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { MulticaRolePlanDialog } from "./MulticaRolePlanDialog";

const LIMITS = { maxSteps: 6, maxConcurrentRuns: 3, freeRetries: 1, breakerFailures: 3, breakerWindowMinutes: 15 };
function fixture() {
	let listener: Parameters<RolePlanBridge["onResult"]>[0] = () => undefined;
	const bridge: RolePlanBridge = {
		roles: vi.fn(async () => ({ ok: true as const, roles: [{ role: "Designer", targetLabel: "Design agent" }, { role: "Builder", targetLabel: "Build squad" }] })),
		preview: vi.fn(async (draft: RolePlanDraftInput) => ({ ok: true as const, preview: {
			id: "preview", hash: "preview-hash", expiresAt: Date.now() + 120_000,
			title: draft.title, serverKey: "local", serverOrigin: "http://127.0.0.1:8080", workspaceId: "ws", limits: LIMITS,
			steps: draft.steps.map((s) => ({ ...s, targetType: "agent" as const, targetLabel: "Design agent" })), ...(draft.mode ? { mode: draft.mode } : {}),
		} })),
		cancelPreview: vi.fn(async () => undefined),
		onResult: vi.fn((next) => { listener = next; return () => undefined; }),
		onActionResult: vi.fn(() => () => undefined),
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

	it("explains how to map a Chief of Staff when none is mapped", async () => {
		render(<MulticaRolePlanDialog projectId="project" sessionId="session" bridge={fixture().bridge} />);
		fireEvent.click(screen.getByRole("button", { name: "Role plan" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Add step" })).toBeEnabled());
		await userEvent.click(screen.getByRole("combobox", { name: "Plan type" }));
		await userEvent.click(await screen.findByRole("option", { name: "Hand to Chief of Staff" }));
		expect(screen.getByRole("status")).toHaveTextContent("No role is mapped to the Chief of Staff.");
		expect(screen.getByRole("button", { name: "Preview plan" })).toBeDisabled();
	});
});
