import { createHash } from "node:crypto";
import type { PublicApiBinding } from "./multica-public-api";
import { ROLE_PLAN_DEFAULT_LIMITS, ROLE_PLAN_LIMIT_BOUNDS } from "../shared/multica-role-plan-confirmation";

export type RolePlanLimits = { maxSteps: number; maxConcurrentRuns: number; freeRetries: number; breakerFailures: number; breakerWindowMinutes: number };

/** Defaults the plan settings start from; the user confirms the limits with each plan. */
export const MULTICA_ROLE_PLAN_DEFAULT_LIMITS: Readonly<RolePlanLimits> = ROLE_PLAN_DEFAULT_LIMITS;
/** Bounds the daemon also enforces. */
export const MULTICA_ROLE_PLAN_LIMIT_BOUNDS: Readonly<Record<keyof RolePlanLimits, readonly [number, number]>> = ROLE_PLAN_LIMIT_BOUNDS;
export const MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS = 3;

export type RolePlanStepIntent = {
	id: string; stage: number; kind: "issue" | "delegation" | "handover"; role: string;
	targetType: "agent" | "squad"; targetId: string; targetLabel: string; runtimeId: string;
	title: string; brief: string;
};
export type RolePlanIntent = {
	binding: PublicApiBinding; multicaProjectId: string; title: string; description: string;
	steps: RolePlanStepIntent[]; limits: RolePlanLimits;
};
/** `firstAttemptAt` is when the first create was journaled, empty before it. */
export type RolePlanIssue = { state: "pending" | "creating" | "created"; issueId: string; identifier: string; attempts: number; firstAttemptAt: string };
export type RolePlanStepState = "pending" | "creating" | "running" | "succeeded" | "failed" | "cancelled";
export type RolePlanStep = {
	id: string; state: RolePlanStepState; issueId: string; identifier: string; delegationRequestId: string;
	attempts: number; retries: number; lastRunId: string; failureCode: string; firstAttemptAt: string;
	/** The step a diff confirmation put in place of this failed or cancelled one; empty otherwise. */
	replacedBy: string;
};
export type RolePlanState = "running" | "paused" | "stopping" | "stopped" | "completed";
export type RolePlanPauseReason = "" | "breaker" | "step_failed" | "step_cancelled" | "target_changed" | "parent_failed";
export type RolePlanEdit = { stepId: string; field: "assignee" | "status" | "deleted"; value: string; at: string };
export type RolePlanApproval = { id: string; userId: string; at: string };
/** One diff confirmation after the first: who confirmed it, when, and the intent hash it replaced. */
export type RolePlanAmendment = { confirmationId: string; confirmedBy: string; confirmedAt: string; previousHash: string };
export type RolePlanRecord = {
	planId: string; projectId: string; sessionId: string;
	confirmationId: string; confirmedBy: string; confirmedAt: string;
	intent: RolePlanIntent; intentHash: string; version: number;
	state: RolePlanState; pauseReason: RolePlanPauseReason;
	parent: RolePlanIssue; steps: RolePlanStep[]; failures: string[]; edits: RolePlanEdit[];
	stop: RolePlanApproval | null;
	amendments: RolePlanAmendment[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STEP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Length-prefixed SHA-256 over the confirmed fields, identical to the daemon's MulticaRolePlanIntentHash. */
export function rolePlanIntentHash(intent: RolePlanIntent): string {
	const values = [intent.binding.serverKey, intent.binding.origin, intent.binding.workspaceId, intent.multicaProjectId, intent.title, intent.description];
	for (const s of intent.steps) values.push(s.id, String(s.stage), s.kind, s.role, s.targetType, s.targetId, s.targetLabel, s.runtimeId, s.title, s.brief);
	const l = intent.limits;
	values.push(...[l.maxSteps, l.maxConcurrentRuns, l.freeRetries, l.breakerFailures, l.breakerWindowMinutes].map(String));
	return createHash("sha256").update(values.map((v) => `${Buffer.byteLength(v)}:${v}`).join("")).digest("hex");
}

const runes = (value: string) => [...value].length;
const filled = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && runes(value) <= max;

/** Refuses a plan the daemon would refuse, with a code the confirmation UI can show. */
export function rolePlanIntentProblem(intent: RolePlanIntent): string | null {
	const limits = intent.limits;
	for (const key of Object.keys(MULTICA_ROLE_PLAN_LIMIT_BOUNDS) as (keyof RolePlanLimits)[]) {
		const [min, max] = MULTICA_ROLE_PLAN_LIMIT_BOUNDS[key];
		if (!Number.isSafeInteger(limits?.[key]) || limits[key] < min || limits[key] > max) return "invalid_limits";
	}
	if (!Array.isArray(intent.steps) || intent.steps.length === 0) return "no_steps";
	if (intent.steps.length > limits.maxSteps) return "too_many_steps";
	if (!UUID.test(intent.binding?.workspaceId ?? "") || (intent.multicaProjectId !== "" && !UUID.test(intent.multicaProjectId))) return "invalid_binding";
	if (!filled(intent.title, 500) || typeof intent.description !== "string" || Buffer.byteLength(intent.description) > 16 * 1024) return "invalid_plan";
	// A hand-over gives the whole plan to one agent: its only step is the parent issue itself.
	if (intent.steps[0].kind === "handover") {
		const s = intent.steps[0];
		if (intent.steps.length !== 1 || intent.description !== "" || s.title !== intent.title || s.stage !== 1 || !STEP_ID.test(s.id)) return "invalid_plan";
		if (s.targetType !== "agent" || s.runtimeId !== "" || !filled(s.role, 60) || !filled(s.targetLabel, 100) || /[[\]()\r\n]/.test(s.targetLabel) || !filled(s.brief, 16 * 1024) || Buffer.byteLength(s.brief) > 16 * 1024 || !UUID.test(s.targetId)) return "invalid_step";
		return null;
	}
	const ids = new Set<string>();
	const titles = new Set([intent.title.toLowerCase()]);
	let stage = 1;
	for (const [n, s] of intent.steps.entries()) {
		if (!STEP_ID.test(s.id) || ids.has(s.id) || titles.has(s.title.toLowerCase())) return "duplicate_step";
		ids.add(s.id);
		titles.add(s.title.toLowerCase());
		if ((n === 0 && s.stage !== 1) || (n > 0 && s.stage !== stage && s.stage !== stage + 1)) return "invalid_stage";
		stage = s.stage;
		if (!filled(s.role, 60) || !filled(s.targetLabel, 100) || /[[\]()\r\n]/.test(s.targetLabel) || !filled(s.title, 500) || !filled(s.brief, 16 * 1024) || Buffer.byteLength(s.brief) > 16 * 1024 || !UUID.test(s.targetId)) return "invalid_step";
		if (s.kind === "issue" ? (s.targetType !== "agent" && s.targetType !== "squad") || s.runtimeId !== "" : s.kind !== "delegation" || s.targetType !== "agent" || !UUID.test(s.runtimeId)) return "invalid_step";
	}
	return null;
}

export const rolePlanStepEnded = (state: RolePlanStepState) => state === "succeeded" || state === "failed" || state === "cancelled";
/** A failed or cancelled step that a diff confirmation replaced no longer holds its stage. */
export const rolePlanStepReplaced = (step: RolePlanStep) => Boolean(step.replacedBy);
export const rolePlanActive = (plan: RolePlanRecord) => plan.state === "running" || plan.state === "paused" || plan.state === "stopping";

const pendingStep = (id: string): RolePlanStep => ({ id, state: "pending", issueId: "", identifier: "", delegationRequestId: "", attempts: 0, retries: 0, lastRunId: "", failureCode: "", firstAttemptAt: "", replacedBy: "" });
/** A step record before anything was attempted, the shape a confirmation creates. */
export const rolePlanPendingStep = pendingStep;

const sameStepIntent = (a: RolePlanStepIntent, b: RolePlanStepIntent) =>
	(Object.keys(a) as (keyof RolePlanStepIntent)[]).every((key) => a[key] === b[key]) && Object.keys(a).length === Object.keys(b).length;

/**
 * The plan after one diff confirmation, as the daemon's AmendsRolePlan accepts it: the binding,
 * project, title, description and every started or ended step stay as they are; pending steps may
 * change or go; `replaces` maps a failed or cancelled step to the new step that takes its place.
 * A paused plan resumes with the change, except one whose parent could not be created: the change
 * cannot fix the parent, so that plan can only be stopped. A hand-over is never changed: the Chief
 * of Staff owns its plan.
 */
export function amendedRolePlan(plan: RolePlanRecord, intent: RolePlanIntent, replaces: Readonly<Record<string, string>>, by: RolePlanApproval): RolePlanRecord {
	if ((plan.state !== "running" && plan.state !== "paused") || plan.stop || plan.pauseReason === "parent_failed" || plan.intent.steps[0]?.kind === "handover") throw new Error("plan_not_amendable");
	const before = plan.intent;
	const { serverKey, origin, workspaceId } = before.binding;
	if (intent.binding.serverKey !== serverKey || intent.binding.origin !== origin || intent.binding.workspaceId !== workspaceId ||
		intent.multicaProjectId !== before.multicaProjectId || intent.title !== before.title || intent.description !== before.description) throw new Error("plan_not_amendable");
	const problem = rolePlanIntentProblem(intent);
	if (problem) throw new Error(problem);
	const next: RolePlanIntent = structuredClone({ ...intent, binding: { serverKey, origin, workspaceId } });
	const hash = rolePlanIntentHash(next);
	if (hash === plan.intentHash) throw new Error("plan_unchanged");
	const old = new Map(plan.steps.map((step, n) => [step.id, { step, intent: before.steps[n], n }]));
	const position = new Map(next.steps.map((s, n) => [s.id, n]));
	for (const [from, to] of Object.entries(replaces)) {
		const prior = old.get(from);
		const at = position.get(to);
		if (!prior || prior.step.replacedBy || (prior.step.state !== "failed" && prior.step.state !== "cancelled") || old.has(to) || at === undefined ||
			(position.get(from) ?? -1) >= at || next.steps[at].stage < prior.intent.stage) throw new Error("invalid_replacement");
	}
	const steps = next.steps.map((s) => {
		const prior = old.get(s.id);
		if (!prior || prior.step.state === "pending") return pendingStep(s.id);
		if (!sameStepIntent(prior.intent, s)) throw new Error("step_started");
		return { ...prior.step, replacedBy: Object.hasOwn(replaces, s.id) ? replaces[s.id] : prior.step.replacedBy || "" };
	});
	for (const [id, prior] of old) if (!position.has(id) && prior.step.state !== "pending") throw new Error("step_started");
	return {
		...structuredClone(plan), intent: next, intentHash: hash, steps,
		...(plan.state === "paused" ? { state: "running" as const, pauseReason: "" as const } : {}),
		amendments: [...plan.amendments, { confirmationId: by.id, confirmedBy: by.userId, confirmedAt: by.at, previousHash: plan.intentHash }],
	};
}
