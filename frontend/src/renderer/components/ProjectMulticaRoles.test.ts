import { describe, expect, it } from "vitest";
import { awarenessState } from "../test/multica-awareness-fixtures";
import { multicaRoleTargets, withRoleTarget } from "./ProjectMulticaRoles";

describe("ProjectMulticaRoles", () => {
	it("lists the Mika system agent as the Chief of Staff, then agents, then squads", () => {
		const state = awarenessState({
			agents: [
				{ serverKey: "cloud", workspaceId: "w1", id: "a1", name: "Builder", runtimeId: null, systemKey: null },
				{ serverKey: "cloud", workspaceId: "w1", id: "mika", name: "Mika", runtimeId: null, systemKey: "mika" },
			],
			squads: [{ serverKey: "cloud", workspaceId: "w1", id: "s1", name: "QA", leaderId: null }],
		});
		expect(multicaRoleTargets(state).map((target) => [target.kind, target.targetId])).toEqual([["chief_of_staff", "mika"], ["agent", "a1"], ["squad", "s1"]]);
	});

	it("drops an unset built-in role but keeps an unset custom role", () => {
		const target = { kind: "squad" as const, serverKey: "cloud", workspaceId: "w1", targetId: "s1", name: "QA" };
		const roles = withRoleTarget(withRoleTarget([{ role: "Reviewer" }], "tester", target), "Reviewer", target);
		expect(roles).toEqual([{ role: "Reviewer", ...target }, { role: "tester", ...target }]);
		expect(withRoleTarget(withRoleTarget(roles, "tester", null), "Reviewer", null)).toEqual([{ role: "Reviewer" }]);
	});
});
