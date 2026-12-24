// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A merge once took upstream's SessionView.tsx whole and silently dropped about
 * 470 lines of fork work. The behaviour is covered in SessionView.test.tsx; this
 * is the cheap tripwire that fails at once if the wiring itself goes missing.
 * Each marker must be imported or declared AND used, so a stray comment cannot
 * satisfy it.
 */
const source = readFileSync(resolve(__dirname, "SessionView.tsx"), "utf8");
const count = (needle: string) => source.split(needle).length - 1;

describe("SessionView keeps the fork's wiring", () => {
	it.each([
		["unsaved-file leave guard", "useUnsavedLeaveGuard", 2],
		["session pane previews", "panePreviews", 2],
		["pane preview inside the inspector rail", "PanePreviewInRail", 2],
		["pane preview component", "SessionPanePreview", 3],
		["on-demand inspector open state", "readInspectorOpen", 2],
		["inspector visibility context", "InspectorPanelVisibleContext", 2],
		["unsaved draft risk publishing (upstream window registry)", "getWindowChatDraftRisks", 2],
		["file draft store", "file-draft-store", 1],
	])("%s (%s)", (_label, marker, minimum) => {
		expect(count(marker)).toBeGreaterThanOrEqual(minimum);
	});

	it("guards the leave only for local, focused panes (a Cloud file keeps its own Save/Discard/Cancel flow)", () => {
		expect(source).toMatch(/useUnsavedLeaveGuard\(\s*activeFileDirty && !session\?\.cloud && paneFocused/);
	});
});
