// @vitest-environment node
import { readFileSync } from "node:fs";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { ROLE_PLAN_CHANGED, ROLE_PLAN_STATUS, rolePlanStages, type RolePlanView } from "../shared/multica-role-plan-view";
import type { RolePlanRecord } from "./multica-role-plan";
import { registerRolePlanViewIpc } from "./multica-role-plan-view-ipc";

const record = (): RolePlanRecord => JSON.parse(readFileSync(new URL("../../../backend/internal/domain/testdata/multica-role-plan.json", import.meta.url), "utf8"));

function fixture(listSession = vi.fn(async (_projectId: string, _sessionId: string) => [record()])) {
	const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
	const shell = { id: 7, mainFrame: {}, isDestroyed: vi.fn(() => false), send: vi.fn() };
	const ipcMain = { handle: (channel: string, callback: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, callback); }, removeHandler: vi.fn() };
	const registration = registerRolePlanViewIpc({ ipcMain, shellWebContents: shell as unknown as WebContents, journal: { listSession } });
	const event = { sender: { id: shell.id }, senderFrame: shell.mainFrame } as unknown as IpcMainInvokeEvent;
	return { handlers, shell, ipcMain, registration, event, listSession, status: (...args: unknown[]) => handlers.get(ROLE_PLAN_STATUS)!(event, ...args) };
}

describe("role-run panel view IPC", () => {
	it("shows a session's plans without briefs, proofs or confirmation identities", async () => {
		const f = fixture();
		const plan = record();
		plan.state = "paused"; plan.pauseReason = "step_failed"; plan.version = 4;
		plan.parent = { state: "created", issueId: "77777777-7777-4777-8777-777777777777", identifier: "MUL-1", attempts: 1, firstAttemptAt: "2026-12-24T09:00:00Z" };
		plan.steps[0] = { ...plan.steps[0], state: "failed", issueId: "88888888-8888-4888-8888-888888888888", identifier: "MUL-2", failureCode: "run_failed", retries: 1, firstAttemptAt: "2026-12-24T09:01:00Z" };
		f.listSession.mockResolvedValueOnce([plan]);
		const result = await f.status("project-1", "session-1");
		expect(f.listSession).toHaveBeenCalledExactlyOnceWith("project-1", "session-1");
		expect(result).toEqual({ ok: true, plans: [{
			planId: plan.planId, version: 4, title: "Ship the export button", state: "paused", pauseReason: "step_failed", confirmedAt: plan.confirmedAt,
			serverKey: "local", workspaceId: "11111111-1111-4111-8111-111111111111",
			parent: { issueId: "77777777-7777-4777-8777-777777777777", identifier: "MUL-1" },
			steps: [
				{ id: "design", stage: 1, role: "Designer", targetType: "agent", targetLabel: "Design agent", title: "Design the export button", state: "failed", issueId: "88888888-8888-4888-8888-888888888888", identifier: "MUL-2", failureCode: "run_failed", retries: 1, startedAt: "2026-12-24T09:01:00Z" },
				{ id: "research", stage: 1, role: "Researcher", targetType: "agent", targetLabel: "Research agent", title: "Research export formats", state: "pending", issueId: "", identifier: "", failureCode: "", retries: 0, startedAt: "" },
				{ id: "build", stage: 2, role: "Builder", targetType: "squad", targetLabel: "Build squad", title: "Build the export button", state: "pending", issueId: "", identifier: "", failureCode: "", retries: 0, startedAt: "" },
			],
		}] });
		const text = JSON.stringify(result);
		for (const secret of ["Sketch the export button", "plan-approval-1", "user-1", plan.intentHash, "127.0.0.1:4444"]) expect(text).not.toContain(secret);
		expect(rolePlanStages((result as { plans: RolePlanView[] }).plans[0]).map((stage) => [stage.stage, stage.steps.map((step) => step.id)])).toEqual([[1, ["design", "research"]], [2, ["build"]]]);
	});

	it("answers only the shell main frame with valid ids, and reports an unavailable journal", async () => {
		const f = fixture();
		for (const event of [{ ...f.event, sender: { id: 99 } }, { ...f.event, senderFrame: {} }]) {
			expect(await f.handlers.get(ROLE_PLAN_STATUS)!(event as IpcMainInvokeEvent, "project-1", "session-1")).toEqual({ ok: false, code: "invalid_request" });
		}
		for (const args of [["", "session-1"], ["project-1", 7], ["project-1", "x".repeat(256)]]) expect(await f.status(...args)).toEqual({ ok: false, code: "invalid_request" });
		expect(f.listSession).not.toHaveBeenCalled();
		f.listSession.mockRejectedValueOnce(new Error("journal_conflict"));
		expect(await f.status("project-1", "session-1")).toEqual({ ok: false, code: "journal_unavailable" });
	});

	it("pushes changes until disposed", async () => {
		const f = fixture();
		f.registration.changed("project-1", "session-1");
		expect(f.shell.send).toHaveBeenCalledExactlyOnceWith(ROLE_PLAN_CHANGED, { projectId: "project-1", sessionId: "session-1" });
		f.registration.dispose();
		f.registration.changed("project-1", "session-1");
		expect(f.shell.send).toHaveBeenCalledTimes(1);
		expect(f.ipcMain.removeHandler).toHaveBeenCalledWith(ROLE_PLAN_STATUS);
		expect(await f.status("project-1", "session-1")).toEqual({ ok: false, code: "invalid_request" });
	});
});
