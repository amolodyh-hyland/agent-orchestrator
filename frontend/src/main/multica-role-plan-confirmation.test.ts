// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { RolePlanConfirmResult, RolePlanDraftInput, RolePlanPreview, RolePlanPreviewResult } from "../shared/multica-role-plan-confirmation";
import { MULTICA_ROLE_PLAN_DEFAULT_LIMITS, rolePlanIntentHash, type RolePlanIntent, type RolePlanRecord } from "./multica-role-plan";
import { createRolePlanConfirmationFlow, rolePlanTargetsMatch, type RolePlanConfirmKind, type RolePlanRoleMapping } from "./multica-role-plan-confirmation";

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const DESIGNER = "33333333-3333-4333-8333-333333333333";
const SQUAD = "66666666-6666-4666-8666-666666666666";
const MEMBER = "99999999-9999-4999-8999-999999999999";
const ORIGIN = "http://127.0.0.1:4444";

const roleMap = (): RolePlanRoleMapping[] => [
	{ role: "Designer", kind: "agent", serverKey: "local", workspaceId: WS, targetId: DESIGNER.toUpperCase(), name: "Design [agent]" },
	{ role: "Builder", kind: "squad", serverKey: "local", workspaceId: WS, targetId: SQUAD, name: "Build squad" },
];
const draft = (extra: Partial<RolePlanDraftInput> = {}): RolePlanDraftInput => ({
	projectId: "project-1", sessionId: "session-1", title: "Ship export", description: "The export plan",
	steps: [
		{ id: "design", stage: 1, role: "Designer", title: "Design it", brief: "Sketch the states." },
		{ id: "build", stage: 2, role: "Builder", title: "Build it", brief: "Implement the design." },
	],
	limits: { ...MULTICA_ROLE_PLAN_DEFAULT_LIMITS }, ...extra,
});

function harness() {
	let clock = 1_000_000;
	let roles: RolePlanRoleMapping[] | null = roleMap();
	const plans = new Map<string, RolePlanRecord>();
	const events: string[] = [];
	const record = (projectId: string, sessionId: string, intent: RolePlanIntent, userId: string): RolePlanRecord => ({
		planId: `plan-${plans.size + 1}`, projectId, sessionId, confirmationId: "c", confirmedBy: userId, confirmedAt: "2026-12-24T09:00:00.000Z",
		intent, intentHash: rolePlanIntentHash(intent), version: 1, state: "running", pauseReason: "",
		parent: { state: "pending", issueId: "", identifier: "", attempts: 0, firstAttemptAt: "" },
		steps: intent.steps.map((s) => ({ id: s.id, state: "pending", issueId: "", identifier: "", delegationRequestId: "", attempts: 0, retries: 0, lastRunId: "", failureCode: "", firstAttemptAt: "" })),
		failures: [], edits: [], stop: null,
	});
	const human = {
		confirmFromUserAction: vi.fn(async (d: { projectId: string; sessionId: string; intent: RolePlanIntent }, approval: { userId: string }) => {
			events.push("runner");
			const plan = record(d.projectId, d.sessionId, d.intent, approval.userId);
			plans.set(plan.planId, plan);
			return structuredClone(plan);
		}),
		stopFromUserAction: vi.fn(async (planId: string) => structuredClone(plans.get(planId)!)),
		resumeFromUserAction: vi.fn(async (planId: string) => structuredClone(plans.get(planId)!)),
		resolveFromUserAction: vi.fn(async (planId: string) => structuredClone(plans.get(planId)!)),
	};
	const advance = vi.fn(async () => undefined);
	let onConfirm: (() => void) | null = null;
	const confirm = vi.fn(async (kind: RolePlanConfirmKind, detail: string) => {
		events.push(`dialog:${kind}`);
		onConfirm?.();
		void detail;
		return answer;
	});
	let answer = true;
	let member: string | null = MEMBER;
	let enabled = true;
	const flow = createRolePlanConfirmationFlow({
		runner: { human: human as never, advance: advance as never },
		journal: { get: async (id) => structuredClone(plans.get(id) ?? null) },
		enabled: () => enabled,
		roles: async () => structuredClone(roles),
		sessionProject: async (sessionId) => (sessionId === "session-1" || sessionId === "session-2" ? "project-1" : "project-2"),
		serverOrigin: async (key) => (key === "local" ? ORIGIN : null),
		actingMember: async () => member,
		confirm,
		now: () => clock,
	});
	return {
		flow, human, advance, confirm, plans, events,
		setRoles(next: RolePlanRoleMapping[] | null) { roles = next; },
		answer(value: boolean) { answer = value; },
		setMember(value: string | null) { member = value; },
		disable() { enabled = false; },
		tick(ms: number) { clock += ms; },
		onConfirm(run: () => void) { onConfirm = run; },
	};
}

const previewOf = (result: RolePlanPreviewResult): RolePlanPreview => {
	if (!result.ok) throw new Error(`no preview: ${JSON.stringify(result)}`);
	return result.preview;
};
const planOf = (result: RolePlanConfirmResult): string => {
	if (!result.ok) throw new Error(`no plan: ${JSON.stringify(result)}`);
	return result.planId;
};

describe("role plan native confirmation", () => {
	it("starts a plan only after the native dialog confirms the exact preview, once", async () => {
		const h = harness();
		const preview = previewOf(await h.flow.preview(draft()));
		expect(h.confirm).not.toHaveBeenCalled();
		expect(preview.steps.map((s) => [s.id, s.targetType, s.targetLabel])).toEqual([["design", "agent", "Design  agent"], ["build", "squad", "Build squad"]]);

		expect(await h.flow.confirmFromRendererAction(preview.id, "f".repeat(64))).toEqual({ ok: false, code: "confirmation_required" });
		const planId = planOf(await h.flow.confirmFromRendererAction(preview.id, preview.hash));
		expect(h.events).toEqual(["dialog:create", "runner"]);
		const [kind, detail] = h.confirm.mock.calls[0];
		expect(kind).toBe("create");
		for (const part of [ORIGIN, WS, "Ship export", "Sketch the states.", "Implement the design.", "Build squad", "at most 6 steps"]) expect(detail).toContain(part);
		const [submitted, approval] = h.human.confirmFromUserAction.mock.calls[0];
		expect(approval.userId).toBe(MEMBER);
		expect(submitted.intent.binding).toEqual({ serverKey: "local", origin: ORIGIN, workspaceId: WS });
		expect(submitted.intent.steps.map((s) => [s.kind, s.targetId])).toEqual([["issue", DESIGNER], ["issue", SQUAD]]);
		expect(h.advance).toHaveBeenCalledWith(planId);

		expect(await h.flow.confirmFromRendererAction(preview.id, preview.hash)).toEqual({ ok: false, code: "confirmation_required" });
		expect(h.human.confirmFromUserAction).toHaveBeenCalledOnce();
	});

	it("does nothing when the dialog is cancelled, the preview expired or was replaced", async () => {
		const h = harness();
		h.answer(false);
		const cancelled = previewOf(await h.flow.preview(draft()));
		expect(await h.flow.confirmFromRendererAction(cancelled.id, cancelled.hash)).toEqual({ ok: false, code: "cancelled" });
		h.answer(true);
		const expired = previewOf(await h.flow.preview(draft()));
		h.tick(121_000);
		expect(await h.flow.confirmFromRendererAction(expired.id, expired.hash)).toEqual({ ok: false, code: "confirmation_required" });
		const first = previewOf(await h.flow.preview(draft()));
		previewOf(await h.flow.preview(draft({ title: "Other" })));
		expect(await h.flow.confirmFromRendererAction(first.id, first.hash)).toEqual({ ok: false, code: "confirmation_required" });
		expect(h.human.confirmFromUserAction).not.toHaveBeenCalled();
	});

	it("refuses a role map that changed while the dialog was open", async () => {
		const h = harness();
		const preview = previewOf(await h.flow.preview(draft()));
		h.onConfirm(() => h.setRoles(roleMap().map((r) => (r.role === "Builder" ? { ...r, targetId: DESIGNER } : r))));
		expect(await h.flow.confirmFromRendererAction(preview.id, preview.hash)).toEqual({ ok: false, code: "target_changed" });
		expect(h.human.confirmFromUserAction).not.toHaveBeenCalled();
	});

	it("refuses drafts that do not map cleanly onto one server and workspace", async () => {
		const h = harness();
		const code = async (input: unknown) => (await h.flow.preview(input) as { code?: string }).code;
		expect(await code(draft({ sessionId: "session-9" }))).toBe("session_mismatch");
		expect(await code(draft({ steps: [{ id: "x", stage: 1, role: "Tester", title: "T", brief: "B" }] }))).toBe("role_unmapped");
		h.setRoles(roleMap().map((r) => (r.role === "Builder" ? { ...r, workspaceId: OTHER_WS } : r)));
		expect(await code(draft())).toBe("mixed_targets");
		h.setRoles(roleMap());
		expect(await code({ ...draft(), extra: true })).toBe("invalid_plan");
		h.setMember(null);
		expect(await code(draft())).toBe("no_credential");
		h.disable();
		expect(await code(draft())).toBe("role_runs_disabled");
		expect(h.confirm).not.toHaveBeenCalled();
	});

	it("runs Stop, Resume and Resolve only after their own native confirmation of the plan the button showed", async () => {
		const h = harness();
		const created = previewOf(await h.flow.preview(draft()));
		const planId = planOf(await h.flow.confirmFromRendererAction(created.id, created.hash));
		const version = h.plans.get(planId)!.version;

		h.answer(false);
		expect(await h.flow.actionFromRendererAction({ action: "stop", planId, version })).toEqual({ planId, action: "stop", result: { ok: false, code: "cancelled" } });
		expect(h.human.stopFromUserAction).not.toHaveBeenCalled();
		h.answer(true);
		const calls = h.confirm.mock.calls.length;
		expect(await h.flow.actionFromRendererAction({ action: "stop", planId, version: version - 1 })).toEqual({ planId, action: "stop", result: { ok: false, code: "plan_changed" } });
		expect(h.confirm.mock.calls).toHaveLength(calls);
		h.onConfirm(() => { h.plans.get(planId)!.version += 1; });
		expect(await h.flow.actionFromRendererAction({ action: "resume", planId, version })).toEqual({ planId, action: "resume", result: { ok: false, code: "plan_changed" } });
		expect(h.human.resumeFromUserAction).not.toHaveBeenCalled();
		h.onConfirm(() => undefined);

		const current = h.plans.get(planId)!.version;
		expect(await h.flow.actionFromRendererAction({ action: "resolve", planId, version: current, stepId: "build" })).toEqual({ planId, action: "resolve", stepId: "build", result: { ok: true } });
		expect(h.confirm.mock.calls.at(-1)![0]).toBe("resolve");
		expect(h.confirm.mock.calls.at(-1)![1]).toContain("Step build");
		expect(h.human.resolveFromUserAction).toHaveBeenCalledWith(planId, "build", expect.objectContaining({ userId: MEMBER }));
		h.human.resumeFromUserAction.mockRejectedValueOnce(new Error("target_changed"));
		expect(await h.flow.actionFromRendererAction({ action: "resume", planId, version: current })).toEqual({ planId, action: "resume", result: { ok: false, code: "target_changed" } });
		expect(await h.flow.actionFromRendererAction({ action: "stop", planId, version: current })).toEqual({ planId, action: "stop", result: { ok: true } });
		expect(h.human.stopFromUserAction).toHaveBeenCalledOnce();
	});

	it("offers only the roles the project maps to a target", async () => {
		const h = harness();
		h.setRoles([...roleMap(), { role: "Tester" }]);
		expect(await h.flow.roles("project-1")).toEqual({ ok: true, roles: [{ role: "Designer", targetLabel: "Design  agent" }, { role: "Builder", targetLabel: "Build squad" }] });
	});
});

describe("rolePlanTargetsMatch", () => {
	const binding = { serverKey: "local", origin: ORIGIN, workspaceId: WS };
	const step = { id: "build", stage: 2, kind: "issue" as const, role: "Builder", targetType: "squad" as const, targetId: SQUAD, targetLabel: "Build squad", runtimeId: "", title: "B", brief: "B" };
	it("matches only the confirmed target, kind, server and workspace", () => {
		expect(rolePlanTargetsMatch(roleMap(), binding, [step])).toBe(true);
		expect(rolePlanTargetsMatch(null, binding, [step])).toBeNull();
		expect(rolePlanTargetsMatch(roleMap().map((r) => ({ ...r, kind: "agent" })), binding, [step])).toBe(false);
		expect(rolePlanTargetsMatch(roleMap().map((r) => ({ ...r, workspaceId: OTHER_WS })), binding, [step])).toBe(false);
		expect(rolePlanTargetsMatch([], binding, [step])).toBe(false);
	});
});
