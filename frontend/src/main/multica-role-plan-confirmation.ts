// The one native confirmation per role plan (design section 7, U4), a diff confirmation for a
// changed plan, and the confirmed Stop, Resume and Resolve actions. Like the delegation
// confirmation, a preview is revalidated before and after the native dialog and is single use.

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	ROLE_PLAN_FAILURE_CODES,
	type RolePlanAction, type RolePlanChangeInput, type RolePlanDraftInput, type RolePlanListResult, type RolePlanPreview,
	type RolePlanPreviewRequest, type RolePlanResult, type RolePlanStepChange, type RolePlanStepDraft, type RolePlanView,
} from "../shared/multica-role-plan-confirmation";
import { createDelegationConfirmationTokens } from "./multica-delegation-confirmation-tokens";
import type { PublicApiBinding } from "./multica-public-api";
import { amendedRolePlan, rolePlanIntentProblem, type RolePlanIntent, type RolePlanLimits, type RolePlanRecord, type RolePlanStepIntent } from "./multica-role-plan";
import type { RolePlanJournal } from "./multica-role-plan-journal";
import type { MulticaRolePlanRunner } from "./multica-role-plan-runner";

/** One row of a project's role map (project config `multicaRoles`). */
export type RolePlanRoleMapping = { role: string; kind?: string; serverKey?: string; workspaceId?: string; targetId?: string; name?: string };
export type RolePlanConfirmKind = "create" | "amend" | "stop" | "resume" | "resolve";

type Options = {
	runner: Pick<MulticaRolePlanRunner, "human" | "advance">;
	journal: Pick<RolePlanJournal, "get" | "listActive">;
	enabled: () => boolean;
	/** The project's role map; null while it cannot be read. */
	roles: (projectId: string) => Promise<readonly RolePlanRoleMapping[] | null>;
	/** The AO project a session belongs to; null when unknown. */
	sessionProject: (sessionId: string) => Promise<string | null>;
	/** The API origin of a configured Multica server; null when the server is not configured. */
	serverOrigin: (serverKey: string) => Promise<string | null>;
	/** The Multica user the consented credential writes as; null while unknown. */
	actingMember: (binding: PublicApiBinding) => Promise<string | null>;
	confirm: (kind: RolePlanConfirmKind, detail: string) => Promise<boolean>;
	now?: () => number;
};
type Entry = {
	preview: RolePlanPreview; request: RolePlanPreviewRequest; intent: RolePlanIntent; pending: boolean;
	projectId: string; sessionId: string; basedOn: string; replaces: Record<string, string>;
};

const TTL_MS = 120_000;
const STEP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const failure = (error: unknown): { ok: false; code: string } => ({
	ok: false, code: error instanceof Error && (ROLE_PLAN_FAILURE_CODES as readonly string[]).includes(error.message) ? error.message : "confirmation_required",
});
const fail = (code: string): never => { throw new Error(code); };

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

function limitsOf(value: unknown): RolePlanLimits {
	const keys = ["maxSteps", "maxConcurrentRuns", "freeRetries", "breakerFailures", "breakerWindowMinutes"] as const;
	if (!exactKeys(value, keys) || !keys.every((key) => Number.isSafeInteger(value[key]))) fail("invalid_limits");
	const v = value as RolePlanLimits;
	return { maxSteps: v.maxSteps, maxConcurrentRuns: v.maxConcurrentRuns, freeRetries: v.freeRetries, breakerFailures: v.breakerFailures, breakerWindowMinutes: v.breakerWindowMinutes };
}
function stepsOf(value: unknown): RolePlanStepDraft[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 12) fail(Array.isArray(value) && value.length === 0 ? "no_steps" : "invalid_step");
	return (value as unknown[]).map((step) => {
		if (!exactKeys(step, ["id", "stage", "role", "title", "brief"]) || !text(step.id, 64) || !STEP_ID.test(step.id) || !Number.isSafeInteger(step.stage) ||
			!text(step.role, 60) || !text(step.title, 500) || !text(step.brief, 16 * 1024)) fail("invalid_step");
		const s = step as RolePlanStepDraft;
		return { id: s.id, stage: s.stage, role: s.role, title: s.title, brief: s.brief };
	});
}
function requestOf(input: unknown): RolePlanPreviewRequest {
	if (exactKeys(input, ["kind", "draft"]) && input.kind === "create") {
		const d = input.draft;
		if (!exactKeys(d, ["projectId", "sessionId", "title", "description", "steps", "limits"]) || !text(d.projectId, 255) || !d.projectId.trim() ||
			!text(d.sessionId, 255) || !d.sessionId.trim() || !text(d.title, 500) || !text(d.description, 16 * 1024)) fail("invalid_plan");
		const draft = d as RolePlanDraftInput;
		return { kind: "create", draft: { projectId: draft.projectId, sessionId: draft.sessionId, title: draft.title, description: draft.description, steps: stepsOf(draft.steps), limits: limitsOf(draft.limits) } };
	}
	if (exactKeys(input, ["kind", "change"]) && input.kind === "amend") {
		const c = input.change;
		if (!exactKeys(c, ["planId", "basedOn", "steps", "limits", "replaces"]) || !text(c.planId, 64) || !text(c.basedOn, 64) || !exactKeys(c.replaces, Object.keys(c.replaces ?? {}))) fail("invalid_plan");
		const change = c as RolePlanChangeInput;
		const replaces: Record<string, string> = {};
		for (const [from, to] of Object.entries(change.replaces)) {
			if (!STEP_ID.test(from) || typeof to !== "string" || !STEP_ID.test(to)) fail("invalid_replacement");
			replaces[from] = to;
		}
		return { kind: "amend", change: { planId: change.planId, basedOn: change.basedOn, steps: stepsOf(change.steps), limits: limitsOf(change.limits), replaces } };
	}
	return fail("invalid_plan");
}

const targetType = (kind: string | undefined): "agent" | "squad" | null => (kind === "agent" || kind === "chief_of_staff" ? "agent" : kind === "squad" ? "squad" : null);
const targetLabel = (mapping: RolePlanRoleMapping) => ([...(mapping.name ?? "").replace(/[[\]()\r\n]/g, " ").trim()].slice(0, 100).join("") || mapping.role);

/** Whether each step's role still maps to the step's confirmed target on the plan's server and workspace; null while the map cannot be read. */
export function rolePlanTargetsMatch(roles: readonly RolePlanRoleMapping[] | null, binding: PublicApiBinding, steps: readonly RolePlanStepIntent[]): boolean | null {
	if (!roles) return null;
	return steps.every((step) => {
		const mapping = roles.find((role) => role.role === step.role);
		return !!mapping && targetType(mapping.kind) === step.targetType && mapping.serverKey === binding.serverKey &&
			mapping.workspaceId?.toLowerCase() === binding.workspaceId.toLowerCase() && mapping.targetId?.toLowerCase() === step.targetId.toLowerCase();
	});
}

function view(plan: RolePlanRecord): RolePlanView {
	return {
		planId: plan.planId, projectId: plan.projectId, sessionId: plan.sessionId, title: plan.intent.title, intentHash: plan.intentHash,
		state: plan.state, pauseReason: plan.pauseReason, parentIdentifier: plan.parent.identifier,
		serverKey: plan.intent.binding.serverKey, serverOrigin: plan.intent.binding.origin, workspaceId: plan.intent.binding.workspaceId,
		limits: { ...plan.intent.limits },
		steps: plan.intent.steps.map((s, n) => ({
			id: s.id, stage: s.stage, role: s.role, targetType: s.targetType, targetLabel: s.targetLabel, title: s.title, brief: s.brief,
			state: plan.steps[n].state, identifier: plan.steps[n].identifier, failureCode: plan.steps[n].failureCode, replacedBy: plan.steps[n].replacedBy,
		})),
	};
}

function limitsLine(l: RolePlanLimits): string {
	return `Limits: at most ${l.maxSteps} steps, ${l.maxConcurrentRuns} runs at once, ${l.freeRetries} free retries per step; pauses after ${l.breakerFailures} failures within ${l.breakerWindowMinutes} minutes.`;
}
function stepLines(preview: RolePlanPreview): string[] {
	return preview.steps.map((s) => {
		const mark = preview.kind === "amend" && s.change !== "unchanged" ? ` [${s.change}${s.replaces ? `, replaces ${s.replaces}` : ""}]` : "";
		return `Stage ${s.stage}, ${s.id}${mark}: ${s.role} → ${s.targetLabel} (${s.targetType})\nTitle: ${s.title}\nBrief:\n${s.brief}`;
	});
}

/** The full native dialog text: every target, brief, write and limit the confirmation covers. */
export function rolePlanConfirmationDetail(preview: RolePlanPreview): string {
	const head = [`Server: ${preview.serverOrigin} (${preview.serverKey})`, `Workspace: ${preview.workspaceId}`, `Plan: ${preview.title}`, limitsLine(preview.limits)];
	if (preview.kind === "create") {
		head.push("Writes: one parent issue, then one sub-issue per step assigned to its target, stage by stage. A failed step may be re-run once with a comment. Stop cancels the plan's runs. Results are read only from these issues.");
	} else {
		const removed = preview.steps.filter((s) => s.change === "removed").map((s) => s.id);
		head.push(`Changes: ${preview.steps.filter((s) => s.change === "added").length} added, ${preview.steps.filter((s) => s.change === "changed").length} changed, ${removed.length} removed${removed.length ? ` (${removed.join(", ")})` : ""}${preview.limitsChanged ? "; limits changed" : ""}.`);
	}
	return [...head, ...stepLines({ ...preview, steps: preview.steps.filter((s) => s.change !== "removed") })].join("\n\n");
}

export function createRolePlanConfirmationFlow(options: Options) {
	const now = options.now ?? Date.now;
	const previews = new Map<string, Entry>();
	const tokens = createDelegationConfirmationTokens(now);
	let disposed = false;
	let generation = 0;
	function invalidate() { generation++; previews.clear(); tokens.clear(); }
	const isCurrent = (entry: Entry) => !disposed && previews.get(entry.preview.id) === entry && entry.preview.expiresAt > now();

	function mapStep(roles: readonly RolePlanRoleMapping[], step: RolePlanStepDraft, binding: PublicApiBinding | null): { intent: RolePlanStepIntent; serverKey: string; workspaceId: string } {
		const mapping = roles.find((role) => role.role === step.role);
		const type = targetType(mapping?.kind);
		if (!mapping || !type || !mapping.serverKey || !mapping.workspaceId || !mapping.targetId) return fail("role_unmapped");
		if (binding && (mapping.serverKey !== binding.serverKey || mapping.workspaceId.toLowerCase() !== binding.workspaceId.toLowerCase())) fail("mixed_targets");
		return {
			intent: { id: step.id, stage: step.stage, kind: "issue", role: step.role, targetType: type, targetId: mapping.targetId.toLowerCase(), targetLabel: targetLabel(mapping), runtimeId: "", title: step.title, brief: step.brief },
			serverKey: mapping.serverKey, workspaceId: mapping.workspaceId.toLowerCase(),
		};
	}

	// Builds the exact intent a request stands for, from the role map as it is now.
	async function build(request: RolePlanPreviewRequest): Promise<{ intent: RolePlanIntent; projectId: string; sessionId: string; plan: RolePlanRecord | null }> {
		if (!options.enabled()) fail("role_runs_disabled");
		if (request.kind === "create") {
			const { draft } = request;
			if ((await options.sessionProject(draft.sessionId)) !== draft.projectId) fail("session_mismatch");
			const roles = (await options.roles(draft.projectId)) ?? fail("role_unmapped");
			const mapped = draft.steps.map((step) => mapStep(roles, step, null));
			const { serverKey, workspaceId } = mapped[0];
			if (mapped.some((m) => m.serverKey !== serverKey || m.workspaceId !== workspaceId)) fail("mixed_targets");
			const origin = (await options.serverOrigin(serverKey)) ?? fail("connection_changed");
			const intent: RolePlanIntent = { binding: { serverKey, origin, workspaceId }, multicaProjectId: "", title: draft.title, description: draft.description, steps: mapped.map((m) => m.intent), limits: draft.limits };
			const problem = rolePlanIntentProblem(intent);
			if (problem) fail(problem);
			return { intent, projectId: draft.projectId, sessionId: draft.sessionId, plan: null };
		}
		const { change } = request;
		const plan = (await options.journal.get(change.planId)) ?? fail("plan_not_found");
		if (plan.intentHash !== change.basedOn) fail("plan_changed");
		const roles = (await options.roles(plan.projectId)) ?? fail("role_unmapped");
		const steps = change.steps.map((step) => {
			const n = plan.intent.steps.findIndex((s) => s.id === step.id);
			// A step that started keeps exactly what was confirmed for it.
			if (n >= 0 && plan.steps[n].state !== "pending") return plan.intent.steps[n];
			return mapStep(roles, step, plan.intent.binding).intent;
		});
		const intent: RolePlanIntent = { ...structuredClone(plan.intent), steps, limits: change.limits };
		const problem = rolePlanIntentProblem(intent);
		if (problem) fail(problem);
		amendedRolePlan(plan, intent, change.replaces, { id: "preview", userId: "preview", at: new Date(now()).toISOString() });
		return { intent, projectId: plan.projectId, sessionId: plan.sessionId, plan };
	}

	function previewOf(request: RolePlanPreviewRequest, intent: RolePlanIntent, plan: RolePlanRecord | null): RolePlanPreview {
		const replaces = request.kind === "amend" ? request.change.replaces : {};
		const before = new Map((plan?.intent.steps ?? []).map((s) => [s.id, s]));
		const changeOf = (s: RolePlanStepIntent): RolePlanStepChange => (!plan ? "added" : !before.has(s.id) ? "added" : isDeepStrictEqual(before.get(s.id), s) ? "unchanged" : "changed");
		const replacedBy = new Map(Object.entries(replaces).map(([from, to]) => [to, from]));
		const steps: RolePlanPreview["steps"] = intent.steps.map((s) => ({
			id: s.id, stage: s.stage, role: s.role, targetType: s.targetType, targetLabel: s.targetLabel, title: s.title, brief: s.brief, change: changeOf(s), replaces: replacedBy.get(s.id) ?? "",
		}));
		for (const s of plan?.intent.steps ?? []) {
			if (!intent.steps.some((next) => next.id === s.id)) steps.push({ id: s.id, stage: s.stage, role: s.role, targetType: s.targetType, targetLabel: s.targetLabel, title: s.title, brief: s.brief, change: "removed", replaces: "" });
		}
		return {
			id: randomUUID(), hash: "", expiresAt: now() + TTL_MS, kind: request.kind, planId: plan?.planId ?? "",
			title: intent.title, serverKey: intent.binding.serverKey, serverOrigin: intent.binding.origin, workspaceId: intent.binding.workspaceId,
			limits: { ...intent.limits }, steps, limitsChanged: !!plan && !isDeepStrictEqual(plan.intent.limits, intent.limits),
		};
	}

	// The request must still stand for exactly the previewed intent, and the credential must name its user.
	async function validate(entry: Entry): Promise<string> {
		if (!isCurrent(entry)) fail("confirmation_required");
		const built = await build(entry.request);
		if (!isDeepStrictEqual(built.intent, entry.intent)) fail("target_changed");
		const member = (await options.actingMember(entry.intent.binding)) ?? fail("no_credential");
		if (!isCurrent(entry)) fail("confirmation_required");
		return member;
	}

	async function planFor(planId: string): Promise<RolePlanRecord> {
		return (await options.journal.get(planId)) ?? fail("plan_not_found");
	}
	function actionDetail(action: RolePlanAction, plan: RolePlanRecord): string {
		const v = view(plan);
		const head = [`Server: ${v.serverOrigin} (${v.serverKey})`, `Workspace: ${v.workspaceId}`, `Plan: ${v.title}${v.parentIdentifier ? ` (${v.parentIdentifier})` : ""}`];
		if (action.action === "stop") head.push("Stop cancels every run this plan started and starts nothing more. Issues stay in Multica.");
		if (action.action === "resume") head.push(`Resume continues the plan as confirmed (paused: ${v.pauseReason || "unknown"}). Steps that have not started run with their confirmed targets and briefs.`);
		if (action.action === "resolve") {
			const step = v.steps.find((s) => s.id === action.stepId);
			head.push(`Step ${action.stepId}${step?.identifier ? ` (${step.identifier})` : ""} could not be stopped automatically, for example because a teammate reassigned it. Confirm only after you have checked it in Multica: AO marks it cancelled and stops tracking it.`);
		}
		return head.join("\n\n");
	}

	return {
		async list(projectId: string, sessionId: string): Promise<RolePlanListResult> {
			try {
				const [plans, roles] = await Promise.all([options.journal.listActive(), options.roles(projectId)]);
				return {
					ok: true, plans: plans.filter((plan) => plan.projectId === projectId && plan.sessionId === sessionId).map(view),
					roles: (roles ?? []).filter((r) => targetType(r.kind) && r.serverKey && r.workspaceId && r.targetId).map((r) => ({ role: r.role, targetLabel: targetLabel(r) })),
				};
			} catch (error) { return failure(error); }
		},
		async preview(input: unknown): Promise<RolePlanResult> {
			try {
				if (disposed) fail("confirmation_required");
				invalidate();
				const version = generation;
				const request = requestOf(input);
				const built = await build(request);
				if (version !== generation) fail("confirmation_required");
				const preview = previewOf(request, built.intent, built.plan);
				const entry: Entry = {
					preview, request, intent: built.intent, pending: false, projectId: built.projectId, sessionId: built.sessionId,
					basedOn: request.kind === "amend" ? request.change.basedOn : "", replaces: request.kind === "amend" ? request.change.replaces : {},
				};
				preview.hash = digest({ kind: preview.kind, planId: preview.planId, basedOn: entry.basedOn, replaces: entry.replaces, intent: entry.intent, projectId: entry.projectId, sessionId: entry.sessionId });
				previews.set(preview.id, entry);
				try { await validate(entry); } catch (error) { previews.delete(preview.id); throw error; }
				return { ok: true, preview: structuredClone(preview) };
			} catch (error) { return failure(error); }
		},
		cancel(id: string) { previews.delete(id); },
		async confirmFromRendererAction(id: string, hash: string): Promise<RolePlanResult> {
			const entry = previews.get(id);
			if (!entry || entry.pending || entry.preview.hash !== hash) return { ok: false, code: "confirmation_required" };
			entry.pending = true;
			try {
				await validate(entry);
				if (!await options.confirm(entry.preview.kind, rolePlanConfirmationDetail(entry.preview))) return { ok: false, code: "cancelled" };
				const member = await validate(entry);
				const token = tokens.mint(hash, entry.preview.expiresAt);
				if (!tokens.consume(token, entry.preview.hash)) fail("confirmation_required");
				const approval = { id: randomUUID(), userId: member, at: new Date(now()).toISOString() };
				const record = entry.request.kind === "create"
					? await options.runner.human.confirmFromUserAction({ projectId: entry.projectId, sessionId: entry.sessionId, intent: structuredClone(entry.intent) }, approval)
					: await options.runner.human.amendFromUserAction(entry.preview.planId, { basedOn: entry.basedOn, intent: structuredClone(entry.intent), replaces: { ...entry.replaces } }, approval);
				void options.runner.advance(record.planId).catch(() => undefined);
				return { ok: true, plan: view(record) };
			} catch (error) { return failure(error); }
			finally { previews.delete(id); }
		},
		async actionFromRendererAction(action: RolePlanAction): Promise<RolePlanResult> {
			try {
				if (disposed) fail("confirmation_required");
				const plan = await planFor(action.planId);
				if (!await options.confirm(action.action, actionDetail(action, plan))) return { ok: false, code: "cancelled" };
				const current = await planFor(action.planId);
				if (current.version !== plan.version) fail("plan_changed");
				const member = await options.actingMember(current.intent.binding).catch(() => null);
				const approval = { id: randomUUID(), userId: member ?? "desktop-user", at: new Date(now()).toISOString() };
				const record = action.action === "resolve" ? await options.runner.human.resolveFromUserAction(action.planId, action.stepId, approval)
					: action.action === "stop" ? await options.runner.human.stopFromUserAction(action.planId, approval)
					: await options.runner.human.resumeFromUserAction(action.planId, approval);
				return { ok: true, plan: view(record) };
			} catch (error) { return failure(error); }
		},
		invalidate,
		dispose() { disposed = true; invalidate(); },
	};
}
