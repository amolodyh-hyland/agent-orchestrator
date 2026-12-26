import { ROLE_PLAN_ACTION_CLICK, ROLE_PLAN_CONFIRM_CLICK, type RolePlanAction } from "./multica-role-plan-confirmation";

const VERSION = /^(0|[1-9][0-9]{0,8})$/;

/** Forwards only trusted, user-activated clicks on enabled role plan buttons: script in the page cannot confirm a plan. */
export function installRolePlanUserAction(doc: Document, invoke: (channel: string, input: { id: string; hash: string } | RolePlanAction) => Promise<unknown>) {
	doc.addEventListener("click", (event) => {
		if (!event.isTrusted || !doc.defaultView?.navigator.userActivation?.isActive || !(event.target instanceof Element)) return;
		const confirm = event.target.closest<HTMLButtonElement>("button[data-role-plan-preview-id]");
		if (confirm) {
			if (!confirm.disabled && confirm.dataset.rolePlanPreviewId && confirm.dataset.rolePlanPreviewHash) {
				void invoke(ROLE_PLAN_CONFIRM_CLICK, { id: confirm.dataset.rolePlanPreviewId, hash: confirm.dataset.rolePlanPreviewHash });
			}
			return;
		}
		const button = event.target.closest<HTMLButtonElement>("button[data-role-plan-action]");
		const planId = button?.dataset.rolePlanId;
		const rawVersion = button?.dataset.rolePlanVersion;
		if (!button || button.disabled || !planId || !rawVersion || !VERSION.test(rawVersion)) return;
		const version = Number(rawVersion);
		const action = button.dataset.rolePlanAction;
		if (action === "stop" || action === "resume") void invoke(ROLE_PLAN_ACTION_CLICK, { action, planId, version });
		else if (action === "resolve" && button.dataset.rolePlanStepId) void invoke(ROLE_PLAN_ACTION_CLICK, { action, planId, version, stepId: button.dataset.rolePlanStepId });
		else if (action === "steer" && button.dataset.rolePlanSteerId) void invoke(ROLE_PLAN_ACTION_CLICK, { action, planId, version, steerId: button.dataset.rolePlanSteerId });
	}, true);
}
