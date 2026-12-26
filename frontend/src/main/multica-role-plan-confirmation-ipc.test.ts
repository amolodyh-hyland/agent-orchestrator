import type { IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { ROLE_PLAN_ACTION_CLICK, ROLE_PLAN_ACTION_RESULT, ROLE_PLAN_CANCEL_PREVIEW, ROLE_PLAN_CHANGE_DRAFT, ROLE_PLAN_CONFIRM_CLICK, ROLE_PLAN_PREVIEW, ROLE_PLAN_PREVIEW_CHANGE, ROLE_PLAN_RESULT, ROLE_PLAN_ROLES, ROLE_PLAN_STEER_PREVIEW } from "../shared/multica-role-plan-confirmation";
import { registerRolePlanConfirmationIpc } from "./multica-role-plan-confirmation-ipc";

function fixture() {
	const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
	const flow = {
		roles: vi.fn(async () => ({ ok: true as const, roles: [] })), preview: vi.fn(async () => ({ ok: false as const, code: "role_unmapped" })), cancel: vi.fn(),
		steerPreview: vi.fn(() => ({ ok: true as const, id: "steer-1" })),
		changeDraft: vi.fn(async () => ({ ok: false as const, code: "plan_not_found" })), previewChange: vi.fn(async () => ({ ok: false as const, code: "plan_changed" })),
		confirmFromRendererAction: vi.fn(async () => ({ ok: false as const, code: "cancelled" })),
		actionFromRendererAction: vi.fn(async (action: { planId: string; action: string; stepId?: string }) => ({ planId: action.planId, action: action.action, stepId: action.stepId, result: { ok: false as const, code: "cancelled" } })), invalidate: vi.fn(), dispose: vi.fn(),
	};
	const shell = { id: 7, mainFrame: {}, isDestroyed: () => false, isFocused: vi.fn(() => true), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
	const ipcMain = { handle: (channel: string, callback: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => { handlers.set(channel, callback); }, removeHandler: vi.fn() };
	const registration = registerRolePlanConfirmationIpc({ ipcMain, flow: flow as never, shellWebContents: shell as unknown as WebContents });
	const event = { sender: { id: shell.id }, senderFrame: shell.mainFrame } as unknown as IpcMainInvokeEvent;
	return { handlers, flow, shell, registration, event };
}
const HASH = "a".repeat(64);

describe("role plan confirmation IPC", () => {
	it("exposes no confirm or action call other than the guarded click channels", () => {
		expect([...fixture().handlers.keys()]).toEqual([ROLE_PLAN_ROLES, ROLE_PLAN_PREVIEW, ROLE_PLAN_STEER_PREVIEW, ROLE_PLAN_CHANGE_DRAFT, ROLE_PLAN_PREVIEW_CHANGE, ROLE_PLAN_CANCEL_PREVIEW, ROLE_PLAN_CONFIRM_CLICK, ROLE_PLAN_ACTION_CLICK]);
	});

	it("ignores other web contents, child frames and an unfocused shell", async () => {
		const f = fixture();
		for (const event of [{ ...f.event, sender: { id: 99 } }, { ...f.event, senderFrame: {} }]) {
			await f.handlers.get(ROLE_PLAN_PREVIEW)!(event as IpcMainInvokeEvent, {});
			expect(await f.handlers.get(ROLE_PLAN_STEER_PREVIEW)!(event as IpcMainInvokeEvent, "plan", "text")).toEqual({ ok: false, code: "invalid_steer" });
			await f.handlers.get(ROLE_PLAN_CHANGE_DRAFT)!(event as IpcMainInvokeEvent, "project", "session", "plan");
			await f.handlers.get(ROLE_PLAN_PREVIEW_CHANGE)!(event as IpcMainInvokeEvent, {});
			await f.handlers.get(ROLE_PLAN_CONFIRM_CLICK)!(event as IpcMainInvokeEvent, { id: "preview", hash: HASH });
			await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(event as IpcMainInvokeEvent, { action: "stop", planId: "plan", version: 2 });
		}
		f.shell.isFocused.mockReturnValue(false);
		await f.handlers.get(ROLE_PLAN_CONFIRM_CLICK)!(f.event, { id: "preview", hash: HASH });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "stop", planId: "plan", version: 2 });
		expect(f.flow.preview).not.toHaveBeenCalled();
		expect(f.flow.steerPreview).not.toHaveBeenCalled();
		expect(f.flow.changeDraft).not.toHaveBeenCalled();
		expect(f.flow.previewChange).not.toHaveBeenCalled();
		expect(f.flow.confirmFromRendererAction).not.toHaveBeenCalled();
		expect(f.flow.actionFromRendererAction).not.toHaveBeenCalled();
	});

	it("passes change drafts and change previews from the shell to the flow", async () => {
		const f = fixture();
		expect(await f.handlers.get(ROLE_PLAN_CHANGE_DRAFT)!(f.event, "project", "session", 7)).toEqual({ ok: false, code: "invalid_request" });
		await f.handlers.get(ROLE_PLAN_CHANGE_DRAFT)!(f.event, "project", "session", "plan");
		expect(f.flow.changeDraft).toHaveBeenCalledExactlyOnceWith("project", "session", "plan");
		await f.handlers.get(ROLE_PLAN_PREVIEW_CHANGE)!(f.event, { planId: "plan" });
		expect(f.flow.previewChange).toHaveBeenCalledExactlyOnceWith({ planId: "plan" });
	});

	it("passes only exact click payloads to the flow and returns the result to the shell", async () => {
		const f = fixture();
		await f.handlers.get(ROLE_PLAN_CONFIRM_CLICK)!(f.event, { id: "preview", hash: HASH, approval: "forged" });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "resolve", planId: "plan", version: 2 });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "delete", planId: "plan", version: 2 });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "stop", planId: "plan" });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "stop", planId: "plan", version: -1 });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "stop", planId: "plan", version: "2" });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "steer", planId: "plan", version: 2 });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "steer", planId: "plan", version: 2, steerId: "steer-1", text: "forged" });
		expect(f.flow.confirmFromRendererAction).not.toHaveBeenCalled();
		expect(f.flow.actionFromRendererAction).not.toHaveBeenCalled();
		await f.handlers.get(ROLE_PLAN_CONFIRM_CLICK)!(f.event, { id: "preview", hash: HASH });
		expect(f.flow.confirmFromRendererAction).toHaveBeenCalledExactlyOnceWith("preview", HASH);
		expect(f.shell.send).toHaveBeenCalledWith(ROLE_PLAN_RESULT, { key: "preview", result: { ok: false, code: "cancelled" } });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "resolve", planId: "plan", version: 2, stepId: "build" });
		expect(f.flow.actionFromRendererAction).toHaveBeenCalledExactlyOnceWith({ action: "resolve", planId: "plan", version: 2, stepId: "build" });
		expect(f.shell.send).toHaveBeenCalledWith(ROLE_PLAN_ACTION_RESULT, { planId: "plan", action: "resolve", stepId: "build", result: { ok: false, code: "cancelled" } });
		await f.handlers.get(ROLE_PLAN_ACTION_CLICK)!(f.event, { action: "steer", planId: "plan", version: 2, steerId: "steer-1" });
		expect(f.flow.actionFromRendererAction).toHaveBeenLastCalledWith({ action: "steer", planId: "plan", version: 2, steerId: "steer-1" });
		expect(await f.handlers.get(ROLE_PLAN_STEER_PREVIEW)!(f.event, "plan", "Ship CSV first.")).toEqual({ ok: true, id: "steer-1" });
		expect(f.flow.steerPreview).toHaveBeenCalledExactlyOnceWith("plan", "Ship CSV first.");
	});

	it("invalidates previews on shell navigation and stops answering after disposal", async () => {
		const f = fixture();
		const [, navigation] = f.shell.on.mock.calls[0] as unknown as [string, (...args: unknown[]) => void];
		navigation({}, "https://artifact.example", false, false);
		expect(f.flow.invalidate).not.toHaveBeenCalled();
		navigation({}, "https://shell.example", false, true);
		expect(f.flow.invalidate).toHaveBeenCalledOnce();
		f.registration.dispose();
		expect(f.flow.dispose).toHaveBeenCalledOnce();
		await f.handlers.get(ROLE_PLAN_PREVIEW)!(f.event, {});
		expect(f.flow.preview).not.toHaveBeenCalled();
	});
});
