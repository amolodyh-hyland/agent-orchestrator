// @vitest-environment node
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createMainProcessDelegationAuthority } from "./multica-delegation-authority";
import type { RolePlanRecord } from "./multica-role-plan";
import { createDaemonRolePlanJournal } from "./multica-role-plan-journal";
import type { RolePlanStepResult } from "./multica-role-plan-results";

const KEY = Buffer.alloc(32, 7);
const authority = createMainProcessDelegationAuthority(KEY);
const ORIGIN = "http://127.0.0.1:4445";
const fixture = (): RolePlanRecord => JSON.parse(readFileSync(new URL("../../../backend/internal/domain/testdata/multica-role-plan.json", import.meta.url), "utf8"));
const sign = (value: string) => createHmac("sha256", KEY).update(value).digest("hex");

function daemon(reply: (request: Record<string, unknown>) => unknown) {
	return vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
		const body = String(init?.body);
		const requestMAC = (init?.headers as Record<string, string>)["X-AO-Delegation-MAC"];
		expect(requestMAC).toBe(sign(`role-plan-v1:${body}`));
		const response = JSON.stringify({ result: reply(JSON.parse(body)) });
		return new Response(response, { status: 200, headers: { "X-AO-Delegation-Response-MAC": sign(`journal-response-v1:${requestMAC}:${response}`) } });
	});
}

describe("daemon role plan journal transport", () => {
	it("signs requests for the role plan purpose and sends the confirmation proof only on reserve", async () => {
		const record = fixture();
		const fetcher = daemon((request) => (request.operation === "get" ? null : request.operation === "listActive" ? [record] : request.record));
		const journal = createDaemonRolePlanJournal(() => ORIGIN, authority, fetcher);
		expect(await journal.get(record.planId)).toBeNull();
		expect(await journal.listActive()).toEqual([record]);
		expect(await journal.reserve(record, "a".repeat(64))).toEqual(record);
		expect(fetcher.mock.calls[0][0]).toBe(`${ORIGIN}/internal/multica-role-plan-journal`);
		expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
		expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toMatchObject({ operation: "reserve", confirmationProof: "a".repeat(64), requestNonce: expect.any(String) });
	});

	it("lists a session's plans and refuses plans of another session", async () => {
		const record = fixture();
		const fetcher = daemon(() => [record]);
		const journal = createDaemonRolePlanJournal(() => ORIGIN, authority, fetcher);
		expect(await journal.listSession(record.projectId, record.sessionId)).toEqual([record]);
		expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ operation: "listSession", projectId: record.projectId, sessionId: record.sessionId });
		await expect(journal.listSession(record.projectId, "other-session")).rejects.toThrow("journal_unavailable");
	});

	it("accepts a save only when the daemon stored exactly the sent record", async () => {
		const record = fixture();
		const exact = createDaemonRolePlanJournal(() => ORIGIN, authority, daemon((request) => ({ ...(request.record as RolePlanRecord), version: record.version + 1 })));
		expect((await exact.save(record)).version).toBe(1);
		const altered = createDaemonRolePlanJournal(() => ORIGIN, authority, daemon((request) => ({ ...(request.record as RolePlanRecord), version: 1, state: "stopped" })));
		await expect(altered.save(record)).rejects.toThrow("journal_unavailable");
		const retargeted = fixture();
		retargeted.intent.steps[0].targetId = "77777777-7777-4777-8777-777777777777";
		await expect(createDaemonRolePlanJournal(() => ORIGIN, authority, daemon(() => retargeted)).get(record.planId)).rejects.toThrow("journal_unavailable");
	});

	it("refuses other origins, forged responses and conflicts", async () => {
		const fetcher = vi.fn<typeof fetch>();
		await expect(createDaemonRolePlanJournal(() => "http://evil.example", authority, fetcher).get("p")).rejects.toThrow("invalid_journal_origin");
		expect(fetcher).not.toHaveBeenCalled();
		const forged = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ result: null }), { status: 200, headers: { "X-AO-Delegation-Response-MAC": "0".repeat(64) } }));
		await expect(createDaemonRolePlanJournal(() => ORIGIN, authority, forged).get("p")).rejects.toThrow("journal_unavailable");
		const conflict = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 409 }));
		await expect(createDaemonRolePlanJournal(() => ORIGIN, authority, conflict).save(fixture())).rejects.toThrow("journal_conflict");
	});

	it("imports and lists step results, refusing a result for another plan or one not marked untrusted", async () => {
		const record = fixture();
		const result: RolePlanStepResult = { planId: record.planId, stepId: "design", issueId: "d0000000-0000-4000-8000-000000000001", status: "imported", reason: "", commentId: "c0000000-0000-4000-8000-000000000001", text: "Done.", digest: "a".repeat(64), byteCount: 5, pullRequests: [], readAt: "2026-12-24T09:10:00.000Z", untrusted: true };
		const fetcher = daemon((request) => (request.operation === "importResult" ? request.result : [result]));
		const journal = createDaemonRolePlanJournal(() => ORIGIN, authority, fetcher);
		expect(await journal.importResult(result)).toEqual(result);
		expect(await journal.listResults(record.planId)).toEqual([result]);
		expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ operation: "importResult", result });
		expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toMatchObject({ operation: "listResults", planId: record.planId });
		await expect(createDaemonRolePlanJournal(() => ORIGIN, authority, daemon(() => [{ ...result, planId: "other" }])).listResults(record.planId)).rejects.toThrow("journal_unavailable");
		await expect(createDaemonRolePlanJournal(() => ORIGIN, authority, daemon(() => ({ ...result, untrusted: false }))).importResult(result)).rejects.toThrow("journal_unavailable");
		await expect(createDaemonRolePlanJournal(() => ORIGIN, authority, daemon(() => ({ result: null }))).listResults(record.planId)).rejects.toThrow("journal_unavailable");
	});
});
