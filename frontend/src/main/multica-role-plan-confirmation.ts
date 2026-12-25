// The one native confirmation per role plan (design section 7, U4), the diff confirmation of a
// change to it, and the confirmed Stop, Resume and Resolve actions. Like the delegation
// confirmation, a preview is revalidated before and after the native dialog and is single use.

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	ROLE_PLAN_ACTION_FAILURE_CODES, ROLE_PLAN_FAILURE_CODES,
	type RolePlanAction, type RolePlanActionResult, type RolePlanChangeDraftResult, type RolePlanChangeInput, type RolePlanConfirmResult,
	type RolePlanDraftInput, type RolePlanPreview, type RolePlanPreviewResult, type RolePlanRoleOption, type RolePlanRolesResult,
	type RolePlanStepChange, type RolePlanStepDraft,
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
	journal: Pick<RolePlanJournal, "get">;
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
type Request = { kind: "create"; draft: RolePlanDraftInput } | { kind: "amend"; change: RolePlanChangeInput };
type Built = { intent: RolePlanIntent; projectId: string; sessionId: string; plan: RolePlanRecord | null };
type Entry = { preview: RolePlanPreview; request: Request; intent: RolePlanIntent; projectId: string; sessionId: string; pending: boolean };

const TTL_MS = 120_000;
const STEP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const failure = (error: unknown, codes: readonly string[] = ROLE_PLAN_FAILURE_CODES): { ok: false; code: string } => ({
	ok: false, code: error instanceof Error && codes.includes(error.message) ? error.message : "confirmation_required",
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
function draftOf(d: unknown): RolePlanDraftInput {
	if (!exactKeys(d, ["projectId", "sessionId", "title", "description", "steps", "limits"]) || !text(d.projectId, 255) || !d.projectId.trim() ||
		!text(d.sessionId, 255) || !d.sessionId.trim() || !text(d.title, 500) || !text(d.description, 16 * 1024)) fail("invalid_plan");
	const draft = d as RolePlanDraftInput;
	return { projectId: draft.projectId, sessionId: draft.sessionId, title: draft.title, description: draft.description, steps: stepsOf(draft.steps), limits: limitsOf(draft.limits) };
}

function changeOf(c: unknown): RolePlanChangeInput {
	if (!exactKeys(c, ["planId", "basedOn", "steps", "limits", "replaces"]) || !text(c.planId, 64) || !text(c.basedOn, 64) ||
		!c.replaces || typeof c.replaces !== "object" || Array.isArray(c.replaces)) fail("invalid_plan");
	const change = c as RolePlanChangeInput;
	const replaces: Record<string, string> = {};
	for (const [from, to] of Object.entries(change.replaces)) {
		if (!STEP_ID.test(from) || typeof to !== "string" || !STEP_ID.test(to)) fail("invalid_replacement");
		replaces[from] = to;
	}
	return { planId: change.planId, basedOn: change.basedOn, steps: stepsOf(change.steps), limits: limitsOf(change.limits), replaces };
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


function limitsLine(l: RolePlanLimits): string {
	return `Limits: at most ${l.maxSteps} steps, ${l.maxConcurrentRuns} runs at once, ${l.freeRetries} free retries per step; pauses after ${l.breakerFailures} failures within ${l.breakerWindowMinutes} minutes.`;
}
function stepLines(preview: RolePlanPreview): string[] {
	return preview.steps.filter((s) => s.change !== "removed").map((s) => {
		const mark = preview.kind === "amend" && s.change !== "unchanged" ? ` [${s.change}${s.replaces ? `, replaces ${s.replaces}` : ""}]` : "";
		return `Stage ${s.stage}, ${s.id}${mark}: ${s.role} → ${s.targetLabel} (${s.targetType})\nTitle: ${s.title}\nBrief:\n${s.brief}`;
	});
}

/** The full native dialog text: every target, brief, write and limit the confirmation covers, and for a change the diff. */
export function rolePlanConfirmationDetail(preview: RolePlanPreview): string {
	const head = [`Server: ${preview.serverOrigin} (${preview.serverKey})`, `Workspace: ${preview.workspaceId}`, `Plan: ${preview.title}`, limitsLine(preview.limits)];
	if (preview.kind === "create") {
		head.push("Writes: one parent issue, then one sub-issue per step assigned to its target, stage by stage. A failed step may be re-run once with a comment. Stop cancels the plan's runs. Results are read only from these issues.");
	} else {
		const count = (change: RolePlanStepChange) => preview.steps.filter((s) => s.change === change).length;
		const removed = preview.steps.filter((s) => s.change === "removed").map((s) => s.id);
		head.push(`Changes: ${count("added")} added, ${count("changed")} changed, ${removed.length} removed${removed.length ? ` (${removed.join(", ")})` : ""}${preview.limitsChanged ? "; limits changed" : ""}. Steps that have started keep what was confirmed for them; a paused plan resumes with this change.`);
	}
	return [...head, ...stepLines(preview)].join("\n\n");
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
	async function build(request: Request): Promise<Built> {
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
		const plan = await planFor(change.planId);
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
		// Refuses here, in the preview, whatever the runner and the daemon would refuse.
		amendedRolePlan(plan, intent, change.replaces, { id: "preview", userId: "preview", at: new Date(now()).toISOString() });
		return { intent, projectId: plan.projectId, sessionId: plan.sessionId, plan };
	}

	function previewOf(intent: RolePlanIntent, plan: RolePlanRecord | null, replaces: Readonly<Record<string, string>>): RolePlanPreview {
		const before = new Map((plan?.intent.steps ?? []).map((s) => [s.id, s]));
		const changeOf = (s: RolePlanStepIntent): RolePlanStepChange => (!before.has(s.id) ? "added" : isDeepStrictEqual(before.get(s.id), s) ? "unchanged" : "changed");
		const replacing = new Map(Object.entries(replaces).map(([from, to]) => [to, from]));
		const row = (s: RolePlanStepIntent, change: RolePlanStepChange) => ({
			id: s.id, stage: s.stage, role: s.role, targetType: s.targetType, targetLabel: s.targetLabel, title: s.title, brief: s.brief, change, replaces: replacing.get(s.id) ?? "",
		});
		const steps = intent.steps.map((s) => row(s, changeOf(s)));
		for (const s of plan?.intent.steps ?? []) if (!intent.steps.some((next) => next.id === s.id)) steps.push({ ...row(s, "removed"), replaces: "" });
		return {
			id: randomUUID(), hash: "", expiresAt: now() + TTL_MS, kind: plan ? "amend" : "create", planId: plan?.planId ?? "",
			title: intent.title, serverKey: intent.binding.serverKey, serverOrigin: intent.binding.origin, workspaceId: intent.binding.workspaceId,
			limits: { ...intent.limits }, limitsChanged: !!plan && !isDeepStrictEqual(plan.intent.limits, intent.limits), steps,
		};
	}

	// The request must still stand for exactly the previewed intent, and the credential must name its user.
	async function validate(entry: Entry): Promise<string> {
		if (!isCurrent(entry)) fail("confirmation_required");
		if (!isDeepStrictEqual((await build(entry.request)).intent, entry.intent)) fail("target_changed");
		const member = (await options.actingMember(entry.intent.binding)) ?? fail("no_credential");
		if (!isCurrent(entry)) fail("confirmation_required");
		return member;
	}

	async function planFor(planId: string): Promise<RolePlanRecord> {
		return (await options.journal.get(planId)) ?? fail("plan_not_found");
	}
	function actionDetail(action: RolePlanAction, plan: RolePlanRecord): string {
		const { binding, title } = plan.intent;
		const head = [`Server: ${binding.origin} (${binding.serverKey})`, `Workspace: ${binding.workspaceId}`, `Plan: ${title}${plan.parent.identifier ? ` (${plan.parent.identifier})` : ""}`];
		if (action.action === "stop") head.push("Stop cancels every run this plan started and starts nothing more. Issues stay in Multica.");
		if (action.action === "resume") head.push(`Resume continues the plan as confirmed (paused: ${plan.pauseReason || "unknown"}). Steps that have not started run with their confirmed targets and briefs.`);
		if (action.action === "resolve") {
			const step = plan.steps.find((s) => s.id === action.stepId);
			head.push(`Step ${action.stepId}${step?.identifier ? ` (${step.identifier})` : ""} could not be stopped automatically, for example because a teammate reassigned it. Confirm only after you have checked it in Multica: AO marks it cancelled and stops tracking it.`);
		}
		return head.join("\n\n");
	}

	const roleOptions = (roles: readonly RolePlanRoleMapping[] | null): RolePlanRoleOption[] =>
		(roles ?? []).filter((r) => targetType(r.kind) && r.serverKey && r.workspaceId && r.targetId).map((r) => ({ role: r.role, targetLabel: targetLabel(r) }));

	async function open(parse: () => Request): Promise<RolePlanPreviewResult> {
		try {
			if (disposed) fail("confirmation_required");
			invalidate();
			const version = generation;
			const request = parse();
			const built = await build(request);
			if (version !== generation) fail("confirmation_required");
			const replaces = request.kind === "amend" ? request.change.replaces : {};
			const preview = previewOf(built.intent, built.plan, replaces);
			const entry: Entry = { preview, request, intent: built.intent, projectId: built.projectId, sessionId: built.sessionId, pending: false };
			preview.hash = digest({
				kind: preview.kind, planId: preview.planId, basedOn: request.kind === "amend" ? request.change.basedOn : "", replaces,
				intent: built.intent, projectId: built.projectId, sessionId: built.sessionId,
			});
			previews.set(preview.id, entry);
			try { await validate(entry); } catch (error) { previews.delete(preview.id); throw error; }
			return { ok: true, preview: structuredClone(preview) };
		} catch (error) { return failure(error); }
	}

	return {
		async roles(projectId: string): Promise<RolePlanRolesResult> {
			try { return { ok: true, roles: roleOptions(await options.roles(projectId)) }; } catch (error) { return failure(error); }
		},
		preview: (input: unknown) => open(() => ({ kind: "create", draft: draftOf(input) })),
		previewChange: (input: unknown) => open(() => ({ kind: "amend", change: changeOf(input) })),
		/** The confirmed plan as the change editor starts from it: only a running or paused plan of this session. */
		async changeDraft(projectId: string, sessionId: string, planId: string): Promise<RolePlanChangeDraftResult> {
			try {
				if (!options.enabled()) fail("role_runs_disabled");
				const plan = await planFor(planId);
				if (plan.projectId !== projectId || plan.sessionId !== sessionId) fail("session_mismatch");
				if ((plan.state !== "running" && plan.state !== "paused") || plan.stop || plan.pauseReason === "parent_failed") fail("plan_not_amendable");
				return { ok: true, draft: {
					planId, basedOn: plan.intentHash, title: plan.intent.title, limits: { ...plan.intent.limits },
					steps: plan.intent.steps.map((s, n) => {
						const step = plan.steps[n];
						return {
							id: s.id, stage: s.stage, role: s.role, title: s.title, brief: s.brief, state: step.state, identifier: step.identifier, targetLabel: s.targetLabel,
							locked: step.state !== "pending", replaceable: (step.state === "failed" || step.state === "cancelled") && !step.replacedBy,
						};
					}),
					roles: roleOptions(await options.roles(projectId)),
				} };
			} catch (error) { return failure(error); }
		},
		cancel(id: string) { previews.delete(id); },
		async confirmFromRendererAction(id: string, hash: string): Promise<RolePlanConfirmResult> {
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
				const { request } = entry;
				const record = request.kind === "create"
					? await options.runner.human.confirmFromUserAction({ projectId: entry.projectId, sessionId: entry.sessionId, intent: structuredClone(entry.intent) }, approval)
					: await options.runner.human.amendFromUserAction(request.change.planId, { basedOn: request.change.basedOn, intent: structuredClone(entry.intent), replaces: { ...request.change.replaces } }, approval);
				void options.runner.advance(record.planId).catch(() => undefined);
				return { ok: true, planId: record.planId };
			} catch (error) { return failure(error); }
			finally { previews.delete(id); }
		},
		async actionFromRendererAction(action: RolePlanAction): Promise<RolePlanActionResult> {
			const answer = (result: RolePlanActionResult["result"]): RolePlanActionResult => ({ planId: action.planId, action: action.action, ...(action.action === "resolve" ? { stepId: action.stepId } : {}), result });
			try {
				if (disposed) fail("confirmation_required");
				// The plan must still be the one the button showed, before and after the dialog.
				const plan = await planFor(action.planId);
				if (plan.version !== action.version) fail("plan_changed");
				if (!await options.confirm(action.action, actionDetail(action, plan))) return answer({ ok: false, code: "cancelled" });
				const current = await planFor(action.planId);
				if (current.version !== plan.version) fail("plan_changed");
				const member = await options.actingMember(current.intent.binding).catch(() => null);
				const approval = { id: randomUUID(), userId: member ?? "desktop-user", at: new Date(now()).toISOString() };
				if (action.action === "resolve") await options.runner.human.resolveFromUserAction(action.planId, action.stepId, approval);
				else if (action.action === "stop") await options.runner.human.stopFromUserAction(action.planId, approval);
				else await options.runner.human.resumeFromUserAction(action.planId, approval);
				return answer({ ok: true });
			} catch (error) { return answer(failure(error, ROLE_PLAN_ACTION_FAILURE_CODES)); }
		},
		invalidate,
		dispose() { disposed = true; invalidate(); },
	};
}
