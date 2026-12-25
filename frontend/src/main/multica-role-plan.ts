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
};
export type RolePlanState = "running" | "paused" | "stopping" | "stopped" | "completed";
export type RolePlanPauseReason = "" | "breaker" | "step_failed" | "step_cancelled" | "target_changed" | "parent_failed";
export type RolePlanEdit = { stepId: string; field: "assignee" | "status" | "deleted"; value: string; at: string };
export type RolePlanApproval = { id: string; userId: string; at: string };
export type RolePlanRecord = {
	planId: string; projectId: string; sessionId: string;
	confirmationId: string; confirmedBy: string; confirmedAt: string;
	intent: RolePlanIntent; intentHash: string; version: number;
	state: RolePlanState; pauseReason: RolePlanPauseReason;
	parent: RolePlanIssue; steps: RolePlanStep[]; failures: string[]; edits: RolePlanEdit[];
	stop: RolePlanApproval | null;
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
export const rolePlanActive = (plan: RolePlanRecord) => plan.state === "running" || plan.state === "paused" || plan.state === "stopping";
