import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { MainProcessDelegationAuthority } from "./multica-delegation-authority";
import { rolePlanIntentHash, type RolePlanRecord } from "./multica-role-plan";
import type { RolePlanStepResult } from "./multica-role-plan-results";

export interface RolePlanJournal {
	get(planId: string): Promise<RolePlanRecord | null>;
	listActive(): Promise<RolePlanRecord[]>;
	reserve(record: RolePlanRecord, confirmationProof: string): Promise<RolePlanRecord>;
	save(record: RolePlanRecord): Promise<RolePlanRecord>;
	/** Records one diff confirmation; the proof covers the new intent and the hash it replaces. */
	amend(record: RolePlanRecord, confirmationProof: string): Promise<RolePlanRecord>;
}

/** A session's newest plans, finished ones included, for its role-run panel. */
export interface RolePlanSessionReader {
	listSession(projectId: string, sessionId: string): Promise<RolePlanRecord[]>;
}

/** The imported results of a plan's ended issue steps. A step's first import wins and never changes. */
export interface RolePlanResultJournal {
	importResult(result: RolePlanStepResult): Promise<RolePlanStepResult>;
	listResults(planId: string): Promise<RolePlanStepResult[]>;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;

async function responseText(response: Response): Promise<string> {
	if (!response.body) throw new Error("journal_unavailable");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = []; let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read(); if (done) break;
			size += value.byteLength; if (size > MAX_RESPONSE_BYTES) throw new Error("journal_unavailable");
			chunks.push(value);
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
	} finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

function plan(value: unknown): RolePlanRecord {
	if (!value || typeof value !== "object" || !("planId" in value) || !("version" in value) || !("intent" in value) || !("intentHash" in value) || typeof value.planId !== "string" || !Number.isSafeInteger(value.version)) throw new Error("journal_unavailable");
	const record = value as RolePlanRecord;
	if (rolePlanIntentHash(record.intent) !== record.intentHash) throw new Error("journal_unavailable");
	return record;
}

function stepResult(value: unknown, planId: string): RolePlanStepResult {
	if (!value || typeof value !== "object") throw new Error("journal_unavailable");
	const result = value as RolePlanStepResult;
	if (result.planId !== planId || typeof result.stepId !== "string" || result.untrusted !== true || typeof result.text !== "string" || !Array.isArray(result.pullRequests) || !["imported", "withheld", "absent"].includes(result.status)) throw new Error("journal_unavailable");
	return result;
}

/** The desktop side of the daemon's role plan journal; requests and responses are authenticated like the delegation journal. */
export function createDaemonRolePlanJournal(origin: () => string | null, authority: MainProcessDelegationAuthority, fetcher: typeof fetch = fetch): RolePlanJournal & RolePlanSessionReader & RolePlanResultJournal {
	async function request(operation: string, body: object): Promise<unknown> {
		const base = origin();
		if (!base) throw new Error("journal_unavailable");
		const parsed = new URL(base);
		if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new Error("invalid_journal_origin");
		const serialized = JSON.stringify({ operation, requestNonce: randomUUID(), ...body });
		const requestMAC = authority.rolePlanRequestMAC(serialized);
		const response = await fetcher(`${parsed.origin}/internal/multica-role-plan-journal`, {
			method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5000),
			headers: { "content-type": "application/json", "X-AO-Delegation-MAC": requestMAC }, body: serialized,
		});
		if (!response.ok) throw new Error(response.status === 409 ? "journal_conflict" : "journal_unavailable");
		const responseBody = await responseText(response);
		if (!authority.verifyResponseMAC(responseBody, requestMAC, response.headers.get("X-AO-Delegation-Response-MAC"))) throw new Error("journal_unavailable");
		const value: unknown = JSON.parse(responseBody);
		if (!value || typeof value !== "object" || !("result" in value)) throw new Error("journal_unavailable");
		return value.result;
	}
	async function write(operation: "reserve" | "save" | "amend", record: RolePlanRecord, confirmationProof?: string) {
		const saved = plan(await request(operation, { record, ...(confirmationProof ? { confirmationProof } : {}) }));
		if (saved.projectId !== record.projectId || saved.confirmationId !== record.confirmationId || saved.intentHash !== record.intentHash || !isDeepStrictEqual(saved.intent, record.intent)) throw new Error("journal_unavailable");
		if (operation !== "reserve" && !isDeepStrictEqual(saved, { ...record, version: record.version + 1 })) throw new Error("journal_unavailable");
		return saved;
	}
	return {
		get: async (planId) => {
			const result = await request("get", { planId });
			if (result === null) return null;
			const record = plan(result);
			if (record.planId !== planId) throw new Error("journal_unavailable");
			return record;
		},
		listActive: async () => {
			const result = await request("listActive", {});
			if (!Array.isArray(result)) throw new Error("journal_unavailable");
			return result.map(plan);
		},
		listSession: async (projectId, sessionId) => {
			const result = await request("listSession", { projectId, sessionId });
			if (!Array.isArray(result)) throw new Error("journal_unavailable");
			const records = result.map(plan);
			if (records.some((record) => record.projectId !== projectId || record.sessionId !== sessionId)) throw new Error("journal_unavailable");
			return records;
		},
		reserve: (record, proof) => write("reserve", record, proof),
		save: (record) => write("save", record),
		amend: (record, proof) => write("amend", record, proof),
		importResult: async (result) => {
			const saved = stepResult(await request("importResult", { result }), result.planId);
			if (saved.stepId !== result.stepId || saved.issueId !== result.issueId) throw new Error("journal_unavailable");
			return saved;
		},
		listResults: async (planId) => {
			const result = await request("listResults", { planId });
			if (!Array.isArray(result)) throw new Error("journal_unavailable");
			return result.map((item) => stepResult(item, planId));
		},
	};
}
