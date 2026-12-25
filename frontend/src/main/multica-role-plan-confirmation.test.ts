// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { RolePlanChangeInput, RolePlanConfirmResult, RolePlanDraftInput, RolePlanPreview, RolePlanPreviewResult } from "../shared/multica-role-plan-confirmation";
import { amendedRolePlan, MULTICA_ROLE_PLAN_DEFAULT_LIMITS, rolePlanIntentHash, rolePlanPendingStep, type RolePlanIntent, type RolePlanRecord } from "./multica-role-plan";
import { createRolePlanConfirmationFlow, rolePlanTargetsMatch, type RolePlanConfirmKind, type RolePlanRoleMapping } from "./multica-role-plan-confirmation";

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const DESIGNER = "33333333-3333-4333-8333-333333333333";
const SQUAD = "66666666-6666-4666-8666-666666666666";
const MEMBER = "99999999-9999-4999-8999-999999999999";
const CHIEF = "88888888-8888-4888-8888-888888888888";
const ORIGIN = "http://127.0.0.1:4444";

const roleMap = (): RolePlanRoleMapping[] => [
	{ role: "Designer", kind: "agent", serverKey: "local", workspaceId: WS, targetId: DESIGNER.toUpperCase(), name: "Design [agent]" },
	{ role: "Builder", kind: "squad", serverKey: "local", workspaceId: WS, targetId: SQUAD, name: "Build squad" },
	{ role: "Chief of Staff", kind: "chief_of_staff", serverKey: "local", workspaceId: WS, targetId: CHIEF, name: "Mika" },
];
const draft = (extra: Partial<RolePlanDraftInput> = {}): RolePlanDraftInput => ({
	projectId: "project-1", sessionId: "session-1", title: "Ship export", description: "The export plan",
	steps: [
		{ id: "design", stage: 1, role: "Designer", title: "Design it", brief: "Sketch the states." },
		{ id: "build", stage: 2, role: "Builder", title: "Build it", brief: "Implement the design." },
	],
	limits: { ...MULTICA_ROLE_PLAN_DEFAULT_LIMITS }, ...extra,
});
const handoverDraft = (extra: Partial<RolePlanDraftInput> = {}): RolePlanDraftInput => draft({
	description: "", mode: "handover", steps: [{ id: "handover", stage: 1, role: "Chief of Staff", title: "Ship export", brief: "Ship the export end to end." }], ...extra,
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
		steps: intent.steps.map((s) => rolePlanPendingStep(s.id)), failures: [], edits: [], stop: null, amendments: [],
	});
	const human = {
		confirmFromUserAction: vi.fn(async (d: { projectId: string; sessionId: string; intent: RolePlanIntent }, approval: { userId: string }) => {
			events.push("runner");
			const plan = record(d.projectId, d.sessionId, d.intent, approval.userId);
			plans.set(plan.planId, plan);
			return structuredClone(plan);
		}),
		amendFromUserAction: vi.fn(async (planId: string, change: { basedOn: string; intent: RolePlanIntent; replaces: Record<string, string> }, approval: { id: string; userId: string; at: string }) => {
			events.push("runner");
			const plan = plans.get(planId)!;
			if (plan.intentHash !== change.basedOn) throw new Error("plan_changed");
			const next = { ...amendedRolePlan(plan, change.intent, change.replaces, approval), version: plan.version + 1 };
			plans.set(planId, next);
			return structuredClone(next);
		}),
		stopFromUserAction: vi.fn(async (planId: string) => structuredClone(plans.get(planId)!)),
		resumeFromUserAction: vi.fn(async (planId: string) => structuredClone(plans.get(planId)!)),
		resolveFromUserAction: vi.fn(async (planId: string) => structuredClone(plans.get(planId)!)),
		steerFromUserAction: vi.fn(async (planId: string, _steer: { id: string; text: string }) => structuredClone(plans.get(planId)!)),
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

	async function confirmed(h: ReturnType<typeof harness>): Promise<RolePlanRecord> {
		const created = previewOf(await h.flow.preview(draft()));
		return h.plans.get(planOf(await h.flow.confirmFromRendererAction(created.id, created.hash)))!;
	}
	const changeOf = (plan: RolePlanRecord, extra: Partial<RolePlanChangeInput> = {}): RolePlanChangeInput => ({
		planId: plan.planId, basedOn: plan.intentHash, limits: { ...plan.intent.limits }, replaces: {},
		steps: plan.intent.steps.map((s) => ({ id: s.id, stage: s.stage, role: s.role, title: s.title, brief: s.brief })), ...extra,
	});

	it("shows a change to a plan as a diff and applies it only after the diff is confirmed", async () => {
		const h = harness();
		const plan = await confirmed(h);
		plan.steps[0].state = "running";
		const change = changeOf(plan, {
			limits: { ...MULTICA_ROLE_PLAN_DEFAULT_LIMITS, maxConcurrentRuns: 2 },
			steps: [
				{ id: "design", stage: 1, role: "Designer", title: "Edited after start", brief: "Ignored" },
				{ id: "build", stage: 2, role: "Builder", title: "Build it", brief: "Implement the new design." },
				{ id: "qa", stage: 3, role: "Designer", title: "Check it", brief: "Review the build." },
			],
		});
		expect(await h.flow.previewChange({ ...change, basedOn: "0".repeat(64) })).toEqual({ ok: false, code: "plan_changed" });
		expect(await h.flow.previewChange(changeOf(plan))).toEqual({ ok: false, code: "plan_unchanged" });
		const diff = previewOf(await h.flow.previewChange(change));
		expect(diff).toMatchObject({ kind: "amend", planId: plan.planId, limitsChanged: true });
		expect(diff.steps.map((s) => [s.id, s.change])).toEqual([["design", "unchanged"], ["build", "changed"], ["qa", "added"]]);
		expect(diff.steps[0].title).toBe("Design it");
		expect(h.human.amendFromUserAction).not.toHaveBeenCalled();

		h.events.length = 0;
		expect(planOf(await h.flow.confirmFromRendererAction(diff.id, diff.hash))).toBe(plan.planId);
		expect(h.events).toEqual(["dialog:amend", "runner"]);
		expect(h.confirm.mock.calls.at(-1)![1]).toContain("1 added, 1 changed, 0 removed; limits changed");
		const [planId, submitted, approval] = h.human.amendFromUserAction.mock.calls[0];
		expect([planId, submitted.basedOn, approval.userId]).toEqual([plan.planId, plan.intentHash, MEMBER]);
		expect(h.plans.get(plan.planId)!.intent.steps.map((s) => s.id)).toEqual(["design", "build", "qa"]);
		expect(await h.flow.confirmFromRendererAction(diff.id, diff.hash)).toEqual({ ok: false, code: "confirmation_required" });
	});

	it("replaces a failed step with a new one, and refuses to remove a step that started", async () => {
		const h = harness();
		const plan = await confirmed(h);
		plan.steps[0].state = "failed";
		const [design, build] = changeOf(plan).steps;
		const steps = [design, { id: "design-2", stage: 1, role: "Designer", title: "Design it (second attempt)", brief: "Sketch the states again." }, build];
		expect(await h.flow.previewChange(changeOf(plan, { steps: steps.filter((s) => s.id !== "design") }))).toEqual({ ok: false, code: "step_started" });
		expect(await h.flow.previewChange(changeOf(plan, { steps, replaces: { build: "design-2" } }))).toEqual({ ok: false, code: "invalid_replacement" });
		expect(await h.flow.previewChange(changeOf(plan, { steps, replaces: { design: "bad id!" } }))).toEqual({ ok: false, code: "invalid_replacement" });
		const diff = previewOf(await h.flow.previewChange(changeOf(plan, { steps, replaces: { design: "design-2" } })));
		expect(diff.steps.map((s) => [s.id, s.change, s.replaces])).toEqual([["design", "unchanged", ""], ["design-2", "added", "design"], ["build", "unchanged", ""]]);
		expect(planOf(await h.flow.confirmFromRendererAction(diff.id, diff.hash))).toBe(plan.planId);
		expect(h.confirm.mock.calls.at(-1)![1]).toContain("[added, replaces design]");
		expect(h.plans.get(plan.planId)!.steps[0].replacedBy).toBe("design-2");
	});

	it("refuses a change when the plan or its role targets moved while the dialog was open", async () => {
		const h = harness();
		const plan = await confirmed(h);
		const change = changeOf(plan, { steps: [...changeOf(plan).steps, { id: "qa", stage: 3, role: "Builder", title: "Check it", brief: "Review." }] });
		const moved = previewOf(await h.flow.previewChange(change));
		h.onConfirm(() => h.setRoles(roleMap().map((r) => (r.role === "Builder" ? { ...r, targetId: DESIGNER } : r))));
		expect(await h.flow.confirmFromRendererAction(moved.id, moved.hash)).toEqual({ ok: false, code: "target_changed" });
		h.onConfirm(() => undefined);
		h.setRoles(roleMap());
		const stale = previewOf(await h.flow.previewChange(change));
		h.onConfirm(() => { const p = h.plans.get(plan.planId)!; h.plans.set(p.planId, { ...p, intentHash: "e".repeat(64) }); });
		expect(await h.flow.confirmFromRendererAction(stale.id, stale.hash)).toEqual({ ok: false, code: "plan_changed" });
		expect(h.human.amendFromUserAction).not.toHaveBeenCalled();
	});

	it("opens a change draft only for a running or paused plan of the same session", async () => {
		const h = harness();
		const plan = await confirmed(h);
		plan.steps[0] = { ...plan.steps[0], state: "failed", identifier: "MUL-2" };
		const result = await h.flow.changeDraft("project-1", "session-1", plan.planId);
		if (!result.ok) throw new Error(result.code);
		expect(result.draft).toMatchObject({ planId: plan.planId, basedOn: plan.intentHash, title: "Ship export" });
		expect(result.draft.steps.map((s) => [s.id, s.state, s.identifier, s.locked, s.replaceable])).toEqual([["design", "failed", "MUL-2", true, true], ["build", "pending", "", false, false]]);
		expect(result.draft.roles.map((r) => r.role)).toEqual(["Designer", "Builder", "Chief of Staff"]);
		expect(await h.flow.changeDraft("project-1", "session-2", plan.planId)).toEqual({ ok: false, code: "session_mismatch" });
		expect(await h.flow.changeDraft("project-1", "session-1", "missing")).toEqual({ ok: false, code: "plan_not_found" });
		plan.intent = { ...plan.intent, steps: [{ ...plan.intent.steps[0], kind: "handover" }] };
		expect(await h.flow.changeDraft("project-1", "session-1", plan.planId)).toEqual({ ok: false, code: "plan_not_amendable" });
		plan.intent = { ...plan.intent, steps: [{ ...plan.intent.steps[0], kind: "issue" }] };
		plan.state = "paused";
		plan.pauseReason = "parent_failed";
		expect(await h.flow.changeDraft("project-1", "session-1", plan.planId)).toEqual({ ok: false, code: "plan_not_amendable" });
		plan.state = "stopping";
		plan.pauseReason = "";
		expect(await h.flow.changeDraft("project-1", "session-1", plan.planId)).toEqual({ ok: false, code: "plan_not_amendable" });
		h.disable();
		expect(await h.flow.changeDraft("project-1", "session-1", plan.planId)).toEqual({ ok: false, code: "role_runs_disabled" });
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

	it("hands an objective to the Chief of Staff only after its own native confirmation", async () => {
		const h = harness();
		const preview = previewOf(await h.flow.preview(handoverDraft()));
		expect(preview).toMatchObject({ mode: "handover", steps: [expect.objectContaining({ id: "handover", targetLabel: "Mika", targetType: "agent" })] });
		planOf(await h.flow.confirmFromRendererAction(preview.id, preview.hash));
		const [kind, detail] = h.confirm.mock.calls[0];
		expect(kind).toBe("handover");
		for (const part of ["Objective: Ship export", "one issue assigned to Mika (Chief of Staff)", "observer", "never changes its status", "Ship the export end to end."]) expect(detail).toContain(part);
		const [submitted] = h.human.confirmFromUserAction.mock.calls[0];
		expect(submitted.intent.description).toBe("");
		expect(submitted.intent.steps).toEqual([expect.objectContaining({ kind: "handover", targetId: CHIEF, title: "Ship export", brief: "Ship the export end to end." })]);
	});

	it("refuses a hand-over that is not one Chief of Staff step", async () => {
		const h = harness();
		const code = async (input: unknown) => (await h.flow.preview(input) as { code?: string }).code;
		expect(await code(handoverDraft({ steps: [{ id: "handover", stage: 1, role: "Designer", title: "T", brief: "B" }] }))).toBe("role_unmapped");
		expect(await code(handoverDraft({ description: "Extra" }))).toBe("invalid_plan");
		expect(await code(handoverDraft({ steps: [...handoverDraft().steps, { id: "more", stage: 1, role: "Designer", title: "T", brief: "B" }] }))).toBe("invalid_plan");
		expect(await code({ ...handoverDraft(), mode: "other" })).toBe("invalid_plan");
		expect(await code(draft({ steps: [{ id: "lead", stage: 1, role: "Chief of Staff", title: "Lead", brief: "B" }] }))).not.toBe("invalid_plan");
	});

	it("posts a steering comment once, for the hand-over it was written for, after a native confirmation of its exact text", async () => {
		const h = harness();
		const preview = previewOf(await h.flow.preview(handoverDraft()));
		const planId = planOf(await h.flow.confirmFromRendererAction(preview.id, preview.hash));
		const version = h.plans.get(planId)!.version;
		expect(h.flow.steerPreview(planId, "  ")).toEqual({ ok: false, code: "invalid_steer" });
		expect(h.flow.steerPreview(planId, "x".repeat(8 * 1024 + 1))).toEqual({ ok: false, code: "invalid_steer" });
		const stale = h.flow.steerPreview(planId, "First draft");
		const steer = h.flow.steerPreview(planId, "Ship CSV first.");
		if (!stale.ok || !steer.ok) throw new Error("no steer");
		expect(await h.flow.actionFromRendererAction({ action: "steer", planId, version, steerId: stale.id })).toMatchObject({ result: { ok: false, code: "confirmation_required" } });
		expect(await h.flow.actionFromRendererAction({ action: "steer", planId: "plan-9", version, steerId: steer.id })).toMatchObject({ result: { ok: false, code: "confirmation_required" } });

		expect(await h.flow.actionFromRendererAction({ action: "steer", planId, version, steerId: steer.id })).toEqual({ planId, action: "steer", result: { ok: true } });
		expect(h.confirm.mock.calls.at(-1)![0]).toBe("steer");
		expect(h.confirm.mock.calls.at(-1)![1]).toContain("Ship CSV first.");
		expect(h.human.steerFromUserAction).toHaveBeenCalledWith(planId, { id: steer.id, text: "Ship CSV first." }, expect.objectContaining({ userId: MEMBER }));
		expect(await h.flow.actionFromRendererAction({ action: "steer", planId, version, steerId: steer.id })).toMatchObject({ result: { ok: false, code: "confirmation_required" } });

		const roles = previewOf(await h.flow.preview(draft()));
		const rolesPlan = planOf(await h.flow.confirmFromRendererAction(roles.id, roles.hash));
		const other = h.flow.steerPreview(rolesPlan, "Hello");
		if (!other.ok) throw new Error("no steer");
		expect(await h.flow.actionFromRendererAction({ action: "steer", planId: rolesPlan, version, steerId: other.id })).toMatchObject({ result: { ok: false, code: "plan_not_steerable" } });
		expect(h.human.steerFromUserAction).toHaveBeenCalledOnce();
	});

	it("offers only the roles the project maps to a target", async () => {
		const h = harness();
		h.setRoles([...roleMap(), { role: "Tester" }]);
		expect(await h.flow.roles("project-1")).toEqual({ ok: true, roles: [{ role: "Designer", targetLabel: "Design  agent" }, { role: "Builder", targetLabel: "Build squad" }, { role: "Chief of Staff", targetLabel: "Mika", chiefOfStaff: true }] });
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
		const handover = { ...step, kind: "handover" as const, role: "Chief of Staff", targetType: "agent" as const, targetId: CHIEF, targetLabel: "Mika" };
		expect(rolePlanTargetsMatch(roleMap(), binding, [handover])).toBe(true);
		expect(rolePlanTargetsMatch(roleMap().map((r) => (r.kind === "chief_of_staff" ? { ...r, kind: "agent" } : r)), binding, [handover])).toBe(false);
	});
});
