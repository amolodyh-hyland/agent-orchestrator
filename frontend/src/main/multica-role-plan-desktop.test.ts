// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveMulticaServer } from "../shared/multica";
import { rolePlanConnection, rolePlanRolesOf } from "./multica-role-plan-desktop";
import type { WatchServer } from "./multica-watch-config";

const server = (extra: Partial<WatchServer> = {}): WatchServer => ({
	serverKey: "", mode: "local", customUrl: "http://127.0.0.1:3000", apiUrl: "http://127.0.0.1:8080", enabled: true,
	credentialSource: "profile", consentGranted: true, workspaces: [], ...extra,
});

describe("role plan desktop wiring", () => {
	it("binds a plan only to its server while that server keeps the same API origin", () => {
		const key = resolveMulticaServer({ mode: "local", customUrl: "http://127.0.0.1:3000", apiUrl: "http://127.0.0.1:8080" })!.key;
		const servers = [server({ serverKey: key })];
		expect(rolePlanConnection(servers, { serverKey: key, origin: "http://127.0.0.1:8080" })).toMatchObject({ credentialSource: "profile", consentGranted: true });
		expect(rolePlanConnection(servers, { serverKey: key, origin: "http://127.0.0.1:9090" })).toBeNull();
		expect(rolePlanConnection([server({ serverKey: "other" })], { serverKey: "other", origin: "http://127.0.0.1:8080" })).toBeNull();
		expect(rolePlanConnection([], { serverKey: key, origin: "http://127.0.0.1:8080" })).toBeNull();
	});

	it("reads the project role map and drops malformed rows", () => {
		expect(rolePlanRolesOf({ project: { config: { multicaRoles: [{ role: "Builder", kind: "squad", targetId: "t", extra: 1 }, { kind: "agent" }, "x"] } } }))
			.toEqual([{ role: "Builder", kind: "squad", serverKey: undefined, workspaceId: undefined, targetId: "t", name: undefined }]);
		expect(rolePlanRolesOf({ project: { config: {} } })).toEqual([]);
		expect(rolePlanRolesOf({})).toBeNull();
	});
});
