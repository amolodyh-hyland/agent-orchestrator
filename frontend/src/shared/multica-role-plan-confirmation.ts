// Renderer ⇄ main contract for confirmed role plans. Every plan change happens in main after a
// trusted click and a native confirmation; the renderer only drafts and shows.

export const ROLE_PLAN_LIST = "multicaRolePlan:list";
export const ROLE_PLAN_PREVIEW = "multicaRolePlan:preview";
export const ROLE_PLAN_CANCEL_PREVIEW = "multicaRolePlan:cancelPreview";
export const ROLE_PLAN_CONFIRM_CLICK = "multicaRolePlan:confirmClick";
export const ROLE_PLAN_ACTION_CLICK = "multicaRolePlan:actionClick";
export const ROLE_PLAN_RESULT = "multicaRolePlan:result";

export type RolePlanLimitsInput = { maxSteps: number; maxConcurrentRuns: number; freeRetries: number; breakerFailures: number; breakerWindowMinutes: number };
export const ROLE_PLAN_DEFAULT_LIMITS: Readonly<RolePlanLimitsInput> = Object.freeze({ maxSteps: 6, maxConcurrentRuns: 3, freeRetries: 1, breakerFailures: 3, breakerWindowMinutes: 15 });
/** Bounds the daemon also enforces. */
export const ROLE_PLAN_LIMIT_BOUNDS: Readonly<Record<keyof RolePlanLimitsInput, readonly [number, number]>> = Object.freeze({
	maxSteps: [1, 12], maxConcurrentRuns: [1, 6], freeRetries: [0, 3], breakerFailures: [1, 10], breakerWindowMinutes: [1, 1440],
});
/** One step as the user drafts it: main maps the role to its target from the project role map. */
export type RolePlanStepDraft = { id: string; stage: number; role: string; title: string; brief: string };
export type RolePlanDraftInput = {
	projectId: string; sessionId: string; title: string; description: string;
	steps: RolePlanStepDraft[]; limits: RolePlanLimitsInput;
};
/** A change to a confirmed plan: `basedOn` is the intent hash it was drafted against; `replaces` maps a failed or cancelled step to its replacement. */
export type RolePlanChangeInput = { planId: string; basedOn: string; steps: RolePlanStepDraft[]; limits: RolePlanLimitsInput; replaces: Record<string, string> };
export type RolePlanPreviewRequest = { kind: "create"; draft: RolePlanDraftInput } | { kind: "amend"; change: RolePlanChangeInput };

export type RolePlanStepView = {
	id: string; stage: number; role: string; targetType: "agent" | "squad"; targetLabel: string; title: string; brief: string;
	state: string; identifier: string; failureCode: string; replacedBy: string;
};
export type RolePlanView = {
	planId: string; projectId: string; sessionId: string; title: string; intentHash: string;
	state: string; pauseReason: string; parentIdentifier: string;
	serverKey: string; serverOrigin: string; workspaceId: string;
	limits: RolePlanLimitsInput; steps: RolePlanStepView[];
};
export type RolePlanStepChange = "added" | "changed" | "removed" | "unchanged";
export type RolePlanPreview = {
	id: string; hash: string; expiresAt: number; kind: "create" | "amend"; planId: string;
	title: string; serverKey: string; serverOrigin: string; workspaceId: string;
	limits: RolePlanLimitsInput;
	steps: (Omit<RolePlanStepView, "state" | "identifier" | "failureCode" | "replacedBy"> & { change: RolePlanStepChange; replaces: string })[];
	limitsChanged: boolean;
};
export type RolePlanAction = { action: "stop" | "resume"; planId: string } | { action: "resolve"; planId: string; stepId: string };
export type RolePlanResult =
	| { ok: true; preview: RolePlanPreview }
	| { ok: true; plan: RolePlanView }
	| { ok: false; code: string };
/** A role a step can take: mapped to a target in the project role map. */
export type RolePlanRoleOption = { role: string; targetLabel: string };
export type RolePlanListResult = { ok: true; plans: RolePlanView[]; roles: RolePlanRoleOption[] } | { ok: false; code: string };

export type RolePlanBridge = {
	list: (projectId: string, sessionId: string) => Promise<RolePlanListResult>;
	preview: (request: RolePlanPreviewRequest) => Promise<RolePlanResult>;
	cancelPreview: (id: string) => Promise<void>;
	onResult: (listener: (value: { key: string; result: RolePlanResult }) => void) => () => void;
};

/** Failure codes the dialog can name; anything else shows as a generic failure. */
export const ROLE_PLAN_FAILURE_CODES = [
	"cancelled", "confirmation_required", "role_runs_disabled", "role_unmapped", "mixed_targets", "target_changed", "no_credential",
	"connection_changed", "invalid_limits", "no_steps", "too_many_steps", "invalid_plan", "invalid_step", "invalid_stage", "duplicate_step",
	"plan_changed", "plan_unchanged", "plan_not_amendable", "invalid_replacement", "step_started", "plan_not_paused", "parent_failed",
	"step_failed", "step_not_unresolved", "plan_not_found", "journal_unavailable", "journal_conflict", "session_mismatch",
] as const;
export type RolePlanFailureCode = (typeof ROLE_PLAN_FAILURE_CODES)[number];
