// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMainProcessDelegationAuthority } from "./multica-delegation-authority";
import { amendedRolePlan, rolePlanIntentHash, rolePlanIntentProblem, type RolePlanIntent, type RolePlanRecord } from "./multica-role-plan";

// Shared with the daemon's domain and authority tests.
const fixture = (): RolePlanRecord => JSON.parse(readFileSync(new URL("../../../backend/internal/domain/testdata/multica-role-plan.json", import.meta.url), "utf8"));
const DAEMON_PROOF = "7fe55f4f032c7fe6a688b74a049b77877a43f02686628a0e2079dd6126b4a24a";
const DAEMON_AMENDMENT_PROOF = "082faeef0e33a14af3e99bceaf3afa9751e9e9e596066b6a23c4ed69e0c6ec43";

describe("role plan record", () => {
	it("hashes the confirmed intent and proves the confirmation exactly as the daemon does", () => {
		const record = fixture();
		expect(rolePlanIntentHash(record.intent)).toBe(record.intentHash);
		expect(createMainProcessDelegationAuthority(Buffer.alloc(32, 7)).rolePlanConfirmationProof(record)).toBe(DAEMON_PROOF);
		const retargeted = structuredClone(record.intent);
		retargeted.steps[2].targetId = "77777777-7777-4777-8777-777777777777";
		expect(rolePlanIntentHash(retargeted)).not.toBe(record.intentHash);
	});

	it("proves a diff confirmation exactly as the daemon does", () => {
		const record = { ...fixture(), amendments: [] };
		const changed = structuredClone(record.intent);
		changed.steps[2].targetId = "77777777-7777-4777-8777-777777777777";
		const amended = amendedRolePlan(record, changed, {}, { id: "amend-1", userId: "user-1", at: "2026-12-24T09:30:00.000Z" });
		expect(amended.amendments).toEqual([{ confirmationId: "amend-1", confirmedBy: "user-1", confirmedAt: "2026-12-24T09:30:00.000Z", previousHash: record.intentHash }]);
		expect(createMainProcessDelegationAuthority(Buffer.alloc(32, 7)).rolePlanAmendmentProof(amended)).toBe(DAEMON_AMENDMENT_PROOF);
		expect(() => amendedRolePlan(record, record.intent, {}, { id: "amend-1", userId: "user-1", at: "2026-12-24T09:30:00.000Z" })).toThrow("plan_unchanged");
		expect(() => amendedRolePlan(record, { ...changed, title: "Another plan" }, {}, { id: "amend-1", userId: "user-1", at: "2026-12-24T09:30:00.000Z" })).toThrow("plan_not_amendable");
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
		const record = { ...fixture(), intent: handover(), amendments: [] };
		const changed = structuredClone(record.intent);
		changed.steps[0].brief = "Another brief";
		expect(() => amendedRolePlan(record, changed, {}, { id: "amend-1", userId: "user-1", at: "2026-12-24T09:30:00.000Z" })).toThrow("plan_not_amendable");
	});
});
