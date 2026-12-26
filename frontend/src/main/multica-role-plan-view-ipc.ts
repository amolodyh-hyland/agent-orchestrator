import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { ROLE_PLAN_CHANGED, ROLE_PLAN_STATUS, type RolePlanStatusResult, type RolePlanView } from "../shared/multica-role-plan-view";
import type { RolePlanRecord } from "./multica-role-plan";
import type { RolePlanSessionReader } from "./multica-role-plan-journal";

/** What the panel shows of a plan: no briefs, confirmation proofs or credentials. */
export function rolePlanView(record: RolePlanRecord): RolePlanView {
	const steps = new Map(record.steps.map((step) => [step.id, step]));
	return {
		planId: record.planId, version: record.version, title: record.intent.title, state: record.state, pauseReason: record.pauseReason,
		confirmedAt: record.confirmedAt, serverKey: record.intent.binding.serverKey, workspaceId: record.intent.binding.workspaceId,
		parent: { issueId: record.parent.issueId, identifier: record.parent.identifier },
		steps: record.intent.steps.map((intent) => {
			const step = steps.get(intent.id);
			return {
				id: intent.id, stage: intent.stage, role: intent.role, targetType: intent.targetType, targetLabel: intent.targetLabel, title: intent.title,
				state: step?.state ?? "pending", issueId: step?.issueId ?? "", identifier: step?.identifier ?? "", failureCode: step?.failureCode ?? "",
				retries: step?.retries ?? 0, startedAt: step?.firstAttemptAt ?? "",
			};
		}),
		...(record.intent.steps[0]?.kind === "handover" ? { handover: true as const } : {}),
	};
}

export function registerRolePlanViewIpc(options: {
	ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
	shellWebContents: Pick<WebContents, "id" | "mainFrame" | "isDestroyed" | "send">;
	journal: RolePlanSessionReader;
}) {
	const { ipcMain, shellWebContents: shell, journal } = options;
	let disposed = false;
	const trusted = (event: IpcMainInvokeEvent) => !disposed && !shell.isDestroyed() && event.sender.id === shell.id && event.senderFrame === shell.mainFrame;
	const id = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 255;
	ipcMain.handle(ROLE_PLAN_STATUS, async (event, projectId: unknown, sessionId: unknown): Promise<RolePlanStatusResult> => {
		if (!trusted(event) || !id(projectId) || !id(sessionId)) return { ok: false, code: "invalid_request" };
		try {
			return { ok: true, plans: (await journal.listSession(projectId, sessionId)).map(rolePlanView) };
		} catch {
			return { ok: false, code: "journal_unavailable" };
		}
	});
	return {
		changed(projectId: string, sessionId: string) {
			if (!disposed && !shell.isDestroyed()) shell.send(ROLE_PLAN_CHANGED, { projectId, sessionId });
		},
		dispose() {
			disposed = true;
			ipcMain.removeHandler(ROLE_PLAN_STATUS);
		},
	};
}
