import { describe, expect, it, vi } from "vitest";
import { installRolePlanUserAction } from "./multica-role-plan-user-action";

describe("role plan confirmation click", () => {
	it("rejects scripted clicks on the confirm and action buttons", () => {
		const invoke = vi.fn(async () => undefined);
		installRolePlanUserAction(document, invoke);
		const confirm = document.createElement("button");
		confirm.dataset.rolePlanPreviewId = "preview"; confirm.dataset.rolePlanPreviewHash = "a".repeat(64);
		const stop = document.createElement("button");
		stop.dataset.rolePlanAction = "stop"; stop.dataset.rolePlanId = "plan"; stop.dataset.rolePlanVersion = "3";
		document.body.append(confirm, stop);
		for (const button of [confirm, stop]) {
			button.click();
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		}
		expect(invoke).not.toHaveBeenCalled();
		confirm.remove(); stop.remove();
	});
});
