// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { resolveMulticaServer } from "../shared/multica";
import type { RolePlanRecord } from "./multica-role-plan";
import { rolePlanConnection, rolePlanJournalWithChanges, rolePlanRolesOf } from "./multica-role-plan-desktop";
import type { RolePlanJournal } from "./multica-role-plan-journal";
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

	it("reports each plan the journal wrote, and nothing when a write fails", async () => {
		const record = { planId: "p", projectId: "project-1", sessionId: "session-1", version: 1 } as RolePlanRecord;
		let fail = false;
		const journal: RolePlanJournal = {
			get: async () => record, listActive: async () => [record],
			reserve: async (r) => { if (fail) throw new Error("journal_unavailable"); return r; },
			save: async (r) => { if (fail) throw new Error("journal_unavailable"); return { ...r, version: r.version + 1 }; },
			amend: async (r) => { if (fail) throw new Error("journal_unavailable"); return { ...r, version: r.version + 1 }; },
		};
		const onChanged = vi.fn(() => { throw new Error("listener"); });
		const wrapped = rolePlanJournalWithChanges(journal, onChanged);
		await wrapped.get("p");
		await wrapped.listActive();
		expect(onChanged).not.toHaveBeenCalled();
		await expect(wrapped.reserve(record, "proof")).resolves.toBe(record);
		await expect(wrapped.save(record)).resolves.toMatchObject({ version: 2 });
		await expect(wrapped.amend(record, "proof")).resolves.toMatchObject({ version: 2 });
		expect(onChanged.mock.calls).toEqual([["project-1", "session-1"], ["project-1", "session-1"], ["project-1", "session-1"]]);
		fail = true;
		await expect(wrapped.save(record)).rejects.toThrow("journal_unavailable");
		await expect(wrapped.amend(record, "proof")).rejects.toThrow("journal_unavailable");
		expect(onChanged).toHaveBeenCalledTimes(3);
		expect(rolePlanJournalWithChanges(journal, undefined)).toBe(journal);
	});
});
