import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import {
	ROLE_PLAN_ACTION_CLICK, ROLE_PLAN_ACTION_RESULT, ROLE_PLAN_CANCEL_PREVIEW, ROLE_PLAN_CHANGE_DRAFT, ROLE_PLAN_CONFIRM_CLICK, ROLE_PLAN_PREVIEW, ROLE_PLAN_PREVIEW_CHANGE, ROLE_PLAN_RESULT, ROLE_PLAN_ROLES, ROLE_PLAN_STEER_PREVIEW, type RolePlanAction,
} from "../shared/multica-role-plan-confirmation";
import type { createRolePlanConfirmationFlow } from "./multica-role-plan-confirmation";

const id = (value: unknown, max = 255): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;

function actionOf(input: unknown): RolePlanAction | null {
	if (!input || typeof input !== "object") return null;
	const value = input as Record<string, unknown>;
	const keys = Object.keys(value).sort().join(",");
	const version = value.version;
	if (!Number.isSafeInteger(version) || (version as number) < 0 || !id(value.planId, 64)) return null;
	if ((value.action === "stop" || value.action === "resume") && keys === "action,planId,version") return { action: value.action, planId: value.planId, version: version as number };
	if (value.action === "resolve" && keys === "action,planId,stepId,version" && id(value.stepId, 64)) return { action: "resolve", planId: value.planId, version: version as number, stepId: value.stepId };
	if (value.action === "steer" && keys === "action,planId,steerId,version" && id(value.steerId, 64)) return { action: "steer", planId: value.planId, version: version as number, steerId: value.steerId };
	return null;
}

/** Plan confirmations and actions run only for a focused click in the shell's main frame; the preload guard forwards only trusted, user-activated clicks. */
export function registerRolePlanConfirmationIpc(options: {
	ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
	shellWebContents: Pick<WebContents, "id" | "mainFrame" | "isDestroyed" | "isFocused" | "send" | "on" | "removeListener">;
	flow: ReturnType<typeof createRolePlanConfirmationFlow>;
}) {
	const { ipcMain, shellWebContents: shell, flow } = options;
	let disposed = false;
	const pending = new Set<string>();
	const trusted = (event: IpcMainInvokeEvent) => !disposed && !shell.isDestroyed() && event.sender.id === shell.id && event.senderFrame === shell.mainFrame;
	const invalidate = (_event: unknown, _url: string, _isInPlace: boolean, isMainFrame: boolean) => { if (isMainFrame) flow.invalidate(); };
	shell.on("did-start-navigation", invalidate);
	async function once(key: string, run: () => Promise<void>) {
		if (pending.has(key)) return;
		pending.add(key);
		try { await run(); } finally { pending.delete(key); }
	}
	ipcMain.handle(ROLE_PLAN_ROLES, (event, projectId: unknown) => (trusted(event) && id(projectId) ? flow.roles(projectId) : { ok: false, code: "invalid_request" }));
	ipcMain.handle(ROLE_PLAN_PREVIEW, (event, request: unknown) => (trusted(event) ? flow.preview(request) : { ok: false, code: "confirmation_required" }));
	ipcMain.handle(ROLE_PLAN_STEER_PREVIEW, (event, planId: unknown, text: unknown) => (trusted(event) && id(planId, 64) ? flow.steerPreview(planId, text) : { ok: false, code: "invalid_steer" }));
	ipcMain.handle(ROLE_PLAN_CHANGE_DRAFT, (event, projectId: unknown, sessionId: unknown, planId: unknown) =>
		(trusted(event) && id(projectId) && id(sessionId) && id(planId, 64) ? flow.changeDraft(projectId, sessionId, planId) : { ok: false, code: "invalid_request" }));
	ipcMain.handle(ROLE_PLAN_PREVIEW_CHANGE, (event, change: unknown) => (trusted(event) ? flow.previewChange(change) : { ok: false, code: "confirmation_required" }));
	ipcMain.handle(ROLE_PLAN_CANCEL_PREVIEW, (event, previewId: unknown) => { if (trusted(event) && typeof previewId === "string") flow.cancel(previewId); });
	ipcMain.handle(ROLE_PLAN_CONFIRM_CLICK, async (event, request: unknown) => {
		if (!trusted(event) || !shell.isFocused() || !request || typeof request !== "object") return;
		const input = request as { id?: unknown; hash?: unknown };
		if (Object.keys(input).length !== 2 || !id(input.id, 64) || !id(input.hash, 64)) return;
		const { id: previewId, hash } = input as { id: string; hash: string };
		await once(previewId, async () => {
			const result = await flow.confirmFromRendererAction(previewId, hash);
			if (trusted(event)) shell.send(ROLE_PLAN_RESULT, { key: previewId, result });
		});
	});
	ipcMain.handle(ROLE_PLAN_ACTION_CLICK, async (event, request: unknown) => {
		const action = actionOf(request);
		if (!trusted(event) || !shell.isFocused() || !action) return;
		await once(`${action.action}:${action.planId}${action.action === "resolve" ? `:${action.stepId}` : action.action === "steer" ? `:${action.steerId}` : ""}`, async () => {
			const result = await flow.actionFromRendererAction(action);
			if (trusted(event)) shell.send(ROLE_PLAN_ACTION_RESULT, result);
		});
	});
	return { dispose() {
		disposed = true;
		flow.dispose();
		shell.removeListener("did-start-navigation", invalidate);
		for (const channel of [ROLE_PLAN_ROLES, ROLE_PLAN_PREVIEW, ROLE_PLAN_STEER_PREVIEW, ROLE_PLAN_CHANGE_DRAFT, ROLE_PLAN_PREVIEW_CHANGE, ROLE_PLAN_CANCEL_PREVIEW, ROLE_PLAN_CONFIRM_CLICK, ROLE_PLAN_ACTION_CLICK]) ipcMain.removeHandler(channel);
	} };
}
