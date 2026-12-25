// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMainProcessDelegationAuthority } from "./multica-delegation-authority";
import { rolePlanIntentHash, rolePlanIntentProblem, type RolePlanIntent, type RolePlanRecord } from "./multica-role-plan";

// Shared with the daemon's domain and authority tests.
const fixture = (): RolePlanRecord => JSON.parse(readFileSync(new URL("../../../backend/internal/domain/testdata/multica-role-plan.json", import.meta.url), "utf8"));
const DAEMON_PROOF = "7fe55f4f032c7fe6a688b74a049b77877a43f02686628a0e2079dd6126b4a24a";

describe("role plan record", () => {
	it("hashes the confirmed intent and proves the confirmation exactly as the daemon does", () => {
		const record = fixture();
		expect(rolePlanIntentHash(record.intent)).toBe(record.intentHash);
		expect(createMainProcessDelegationAuthority(Buffer.alloc(32, 7)).rolePlanConfirmationProof(record)).toBe(DAEMON_PROOF);
		const retargeted = structuredClone(record.intent);
		retargeted.steps[2].targetId = "77777777-7777-4777-8777-777777777777";
		expect(rolePlanIntentHash(retargeted)).not.toBe(record.intentHash);
	});

	it("refuses a draft the daemon would refuse", () => {
		const base = fixture().intent;
		expect(rolePlanIntentProblem(base)).toBeNull();
		const cases: [string, (intent: RolePlanIntent) => void][] = [
			["invalid_limits", (i) => { i.limits.maxConcurrentRuns = 7; }],
			["invalid_limits", (i) => { i.limits.freeRetries = 1.5; }],
			["no_steps", (i) => { i.steps = []; }],
			["too_many_steps", (i) => { i.limits.maxSteps = 2; }],
			["invalid_binding", (i) => { i.binding = { ...i.binding, workspaceId: "workspace" }; }],
			["duplicate_step", (i) => { i.steps[1].id = "design"; }],
			["duplicate_step", (i) => { i.steps[1].title = i.steps[0].title.toUpperCase(); }],
			["invalid_stage", (i) => { i.steps[2].stage = 3; }],
			["invalid_stage", (i) => { i.steps[0].stage = 2; }],
			["invalid_step", (i) => { i.steps[0].runtimeId = i.steps[1].runtimeId; }],
			["invalid_step", (i) => { i.steps[1].targetType = "squad"; }],
			["invalid_step", (i) => { i.steps[0].targetLabel = "[Design](mention://agent/x)"; }],
		];
		for (const [code, change] of cases) {
			const intent = structuredClone(base);
			change(intent);
			expect(rolePlanIntentProblem(intent), code).toBe(code);
		}
	});

	it("accepts a hand-over only as one Chief of Staff step that is the plan itself", () => {
		const handover = (): RolePlanIntent => {
			const intent = fixture().intent;
			intent.description = "";
			intent.steps = [{ ...intent.steps[0], id: "handover", kind: "handover", title: intent.title }];
			return intent;
		};
		expect(rolePlanIntentProblem(handover())).toBeNull();
		const cases: [string, (intent: RolePlanIntent) => void][] = [
			["invalid_plan", (i) => { i.description = "More"; }],
			["invalid_plan", (i) => { i.steps[0].title = "Other"; }],
			["invalid_plan", (i) => { i.steps.push({ ...fixture().intent.steps[2] }); }],
			["invalid_step", (i) => { i.steps[0].targetType = "squad"; }],
			["invalid_step", (i) => { i.steps[0].brief = ""; }],
			["invalid_step", (i) => { i.steps = [{ ...fixture().intent.steps[0] }, { ...i.steps[0], id: "lead", title: "Lead" }]; }],
		];
		for (const [code, change] of cases) {
			const intent = handover();
			change(intent);
			expect(rolePlanIntentProblem(intent), code).toBe(code);
		}
	});
});
