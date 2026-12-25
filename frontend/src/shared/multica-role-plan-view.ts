// Renderer ⇄ main contract for the session's role-run panel. Read-only: plan changes go through
// the trusted-click actions of the role plan confirmation flow.

export const ROLE_PLAN_STATUS = "multicaRolePlan:status";
export const ROLE_PLAN_CHANGED = "multicaRolePlan:changed";

export type RolePlanViewState = "running" | "paused" | "stopping" | "stopped" | "completed";
export type RolePlanViewStepState = "pending" | "creating" | "running" | "succeeded" | "failed" | "cancelled";

export type RolePlanStepView = {
	id: string; stage: number; role: string; targetType: "agent" | "squad"; targetLabel: string; title: string;
	state: RolePlanViewStepState; issueId: string; identifier: string; failureCode: string; retries: number;
	/** When the step's issue was first created, empty before that. */
	startedAt: string;
};
export type RolePlanView = {
	planId: string; version: number; title: string; state: RolePlanViewState; pauseReason: string; confirmedAt: string;
	serverKey: string; workspaceId: string;
	parent: { issueId: string; identifier: string };
	steps: RolePlanStepView[];
	/** A hand-over: the parent issue is the only step, assigned to the Chief of Staff. */
	handover?: true;
};
export type RolePlanStatusResult = { ok: true; plans: RolePlanView[] } | { ok: false; code: string };
export type RolePlanChangedEvent = { projectId: string; sessionId: string };

export type RolePlanViewBridge = {
	status: (projectId: string, sessionId: string) => Promise<RolePlanStatusResult>;
	onChanged: (listener: (event: RolePlanChangedEvent) => void) => () => void;
};

export type RolePlanStageView = { stage: number; steps: RolePlanStepView[] };

/** Steps grouped by stage, in plan order. */
export function rolePlanStages(plan: Pick<RolePlanView, "steps">): RolePlanStageView[] {
	const stages: RolePlanStageView[] = [];
	for (const step of plan.steps) {
		const last = stages[stages.length - 1];
		if (last?.stage === step.stage) last.steps.push(step);
		else stages.push({ stage: step.stage, steps: [step] });
	}
	return stages;
}
