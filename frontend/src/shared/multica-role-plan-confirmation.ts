// Renderer ⇄ main contract for confirmed role plans. Every plan change happens in main after a
// trusted click and a native confirmation; the renderer only drafts and shows.

export const ROLE_PLAN_ROLES = "multicaRolePlan:roles";
export const ROLE_PLAN_PREVIEW = "multicaRolePlan:preview";
export const ROLE_PLAN_CHANGE_DRAFT = "multicaRolePlan:changeDraft";
export const ROLE_PLAN_PREVIEW_CHANGE = "multicaRolePlan:previewChange";
export const ROLE_PLAN_CANCEL_PREVIEW = "multicaRolePlan:cancelPreview";
export const ROLE_PLAN_CONFIRM_CLICK = "multicaRolePlan:confirmClick";
export const ROLE_PLAN_RESULT = "multicaRolePlan:result";
export const ROLE_PLAN_ACTION_CLICK = "multicaRolePlan:actionClick";
export const ROLE_PLAN_ACTION_RESULT = "multicaRolePlan:actionResult";
export const ROLE_PLAN_STEER_PREVIEW = "multicaRolePlan:steerPreview";
/** Longest steering comment, in UTF-8 bytes. */
export const ROLE_PLAN_STEER_MAX_BYTES = 8 * 1024;

export type RolePlanLimitsInput = { maxSteps: number; maxConcurrentRuns: number; freeRetries: number; breakerFailures: number; breakerWindowMinutes: number };
export const ROLE_PLAN_DEFAULT_LIMITS: Readonly<RolePlanLimitsInput> = Object.freeze({ maxSteps: 6, maxConcurrentRuns: 3, freeRetries: 1, breakerFailures: 3, breakerWindowMinutes: 15 });
/** Bounds the daemon also enforces. */
export const ROLE_PLAN_LIMIT_BOUNDS: Readonly<Record<keyof RolePlanLimitsInput, readonly [number, number]>> = Object.freeze({
	maxSteps: [1, 12], maxConcurrentRuns: [1, 6], freeRetries: [0, 3], breakerFailures: [1, 10], breakerWindowMinutes: [1, 1440],
});
/**
 * One step as the user drafts it: main maps the role to its target from the project role map.
 * A hand-over has one step, whose role maps to the Chief of Staff and whose title is the plan title.
 */
export type RolePlanStepDraft = { id: string; stage: number; role: string; title: string; brief: string };
export type RolePlanDraftInput = {
	projectId: string; sessionId: string; title: string; description: string;
	steps: RolePlanStepDraft[]; limits: RolePlanLimitsInput;
	/** "handover" gives the whole objective to the Chief of Staff, who plans and runs it in Multica. */
	mode?: "handover";
};

/** A change to a confirmed plan: `basedOn` is the intent hash it was drafted against; `replaces` maps a failed or cancelled step to its replacement. */
export type RolePlanChangeInput = { planId: string; basedOn: string; steps: RolePlanStepDraft[]; limits: RolePlanLimitsInput; replaces: Record<string, string> };
/** One step of a confirmed plan as the change editor shows it. Only a pending step can change; a failed or cancelled one can be replaced. */
export type RolePlanChangeStep = RolePlanStepDraft & { state: string; identifier: string; targetLabel: string; locked: boolean; replaceable: boolean };
export type RolePlanChangeDraft = { planId: string; basedOn: string; title: string; limits: RolePlanLimitsInput; steps: RolePlanChangeStep[]; roles: RolePlanRoleOption[] };
export type RolePlanChangeDraftResult = { ok: true; draft: RolePlanChangeDraft } | { ok: false; code: string };

export type RolePlanStepChange = "added" | "changed" | "removed" | "unchanged";
export type RolePlanStepPreview = {
	id: string; stage: number; role: string; targetType: "agent" | "squad"; targetLabel: string; title: string; brief: string;
	/** Always "added" for a new plan. */
	change: RolePlanStepChange;
	/** The failed or cancelled step this one replaces; empty otherwise. */
	replaces: string;
};
export type RolePlanPreview = {
	id: string; hash: string; expiresAt: number;
	/** "amend" is a diff confirmation of plan `planId`. */
	kind: "create" | "amend"; planId: string;
	title: string; serverKey: string; serverOrigin: string; workspaceId: string;
	limits: RolePlanLimitsInput; limitsChanged: boolean; steps: RolePlanStepPreview[];
	mode?: "handover";
};
export type RolePlanPreviewResult = { ok: true; preview: RolePlanPreview } | { ok: false; code: string };
/** The outcome of a confirm click, sent on ROLE_PLAN_RESULT keyed by the preview id. */
export type RolePlanConfirmResult = { ok: true; planId: string } | { ok: false; code: string };

/** A role a step can take: mapped to a target in the project role map. */
export type RolePlanRoleOption = { role: string; targetLabel: string; chiefOfStaff?: true };
export type RolePlanRolesResult = { ok: true; roles: RolePlanRoleOption[] } | { ok: false; code: string };

/**
 * A plan action from a trusted click on a button carrying `data-role-plan-action` (stop, resume,
 * resolve or steer), `data-role-plan-id`, `data-role-plan-version`, for resolve `data-role-plan-step-id`
 * and for steer `data-role-plan-steer-id` (from steerPreview).
 * The version is the plan version the button was rendered from; a newer plan is refused as plan_changed.
 */
export type RolePlanAction =
	| { action: "stop" | "resume"; planId: string; version: number }
	| { action: "resolve"; planId: string; version: number; stepId: string }
	| { action: "steer"; planId: string; version: number; steerId: string };
/** A steering comment held in main until its trusted click; `id` goes on the steer button. */
export type RolePlanSteerPreviewResult = { ok: true; id: string } | { ok: false; code: string };
/** The outcome of a plan action, sent on ROLE_PLAN_ACTION_RESULT. `cancelled` means the user dismissed the native dialog. */
export type RolePlanActionResult = {
	planId: string; action: RolePlanAction["action"]; stepId?: string;
	result: { ok: true } | { ok: false; code: string };
};

export type RolePlanBridge = {
	roles: (projectId: string) => Promise<RolePlanRolesResult>;
	preview: (draft: RolePlanDraftInput) => Promise<RolePlanPreviewResult>;
	changeDraft: (projectId: string, sessionId: string, planId: string) => Promise<RolePlanChangeDraftResult>;
	previewChange: (change: RolePlanChangeInput) => Promise<RolePlanPreviewResult>;
	cancelPreview: (id: string) => Promise<void>;
	onResult: (listener: (value: { key: string; result: RolePlanConfirmResult }) => void) => () => void;
	onActionResult: (listener: (value: RolePlanActionResult) => void) => () => void;
	/** Holds the text of a steering comment for a hand-over plan; posting it needs the trusted steer click. */
	steerPreview?: (planId: string, text: string) => Promise<RolePlanSteerPreviewResult>;
};

/** Failure codes a plan action can report; anything else shows as a generic failure. */
export const ROLE_PLAN_ACTION_FAILURE_CODES = [
	"cancelled", "confirmation_required", "role_runs_disabled", "target_changed", "plan_changed", "plan_not_paused", "parent_failed",
	"step_failed", "step_not_unresolved", "plan_not_found", "journal_unavailable", "journal_conflict", "plan_not_steerable", "invalid_steer", "steer_failed",
] as const;
/** Failure codes the plan dialog can name; anything else shows as a generic failure. */
export const ROLE_PLAN_FAILURE_CODES = [
	...ROLE_PLAN_ACTION_FAILURE_CODES, "role_unmapped", "mixed_targets", "no_credential", "connection_changed", "invalid_limits", "no_steps",
	"too_many_steps", "invalid_plan", "invalid_step", "invalid_stage", "duplicate_step", "session_mismatch",
	"plan_unchanged", "plan_not_amendable", "invalid_replacement", "step_started",
] as const;
export type RolePlanFailureCode = (typeof ROLE_PLAN_FAILURE_CODES)[number];
