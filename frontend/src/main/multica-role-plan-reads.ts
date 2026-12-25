// The reads a role plan needs, made with the same consented credential its writes use: the acting
// member, a plan issue with its runs, and a parent's children. Each read is a GET on the P1 allow-list.

import { createHash } from "node:crypto";
import { validateMulticaServerUrl, type MulticaServer } from "../shared/multica";
import type { MulticaCredentialSource } from "../shared/multica-awareness";
import type { MulticaCredentials } from "./multica-credentials";
import type { PublicApiBinding } from "./multica-public-api";
import { createFetchTransport, createMulticaReadClient, createReadBudget, type FetchLike, type MulticaReadClient, type ReadResult } from "./multica-read-client";
import { listItems, projectIssue, projectRun } from "./multica-read-model";
import type { RolePlanIssueObservation, RolePlanObservedIssue } from "./multica-role-plan-runner";

/** The connection a binding's server is watched with, or null when it is not configured. */
export type RolePlanConnection = { server: MulticaServer; credentialSource: MulticaCredentialSource; consentGranted: boolean };

export type RolePlanReadsOptions = {
	connection: (binding: PublicApiBinding) => Promise<RolePlanConnection | null>;
	credentials: Pick<MulticaCredentials, "resolve">;
	fetch: FetchLike;
	now?: () => number;
};

export type MulticaRolePlanReads = {
	observeIssue: (binding: PublicApiBinding, issueId: string) => Promise<RolePlanIssueObservation | null>;
	listChildren: (binding: PublicApiBinding, parentIssueId: string) => Promise<RolePlanObservedIssue[] | null>;
	actingMember: (binding: PublicApiBinding) => Promise<string | null>;
};

const MAX_MEMBERS = 16;

/** The issue fields a plan needs, with its creator; null when the response is not a usable issue. */
export function projectObservedIssue(raw: unknown, workspaceId: string): RolePlanObservedIssue | null {
	const issue = projectIssue(raw, workspaceId);
	if (!issue || typeof raw !== "object" || raw === null) return null;
	const { creator_type: creatorType, creator_id: creatorId, created_at: createdAt } = raw as Record<string, unknown>;
	if (typeof creatorType !== "string" || typeof creatorId !== "string" || typeof createdAt !== "string") return null;
	if (creatorType.length > 40 || creatorId.length > 80 || createdAt.length > 40) return null;
	return { ...issue, creatorType, creatorId, createdAt };
}

export function createMulticaRolePlanReads(options: RolePlanReadsOptions): MulticaRolePlanReads {
	const now = options.now ?? Date.now;
	const budgets = new Map<string, ReturnType<typeof createReadBudget>>();
	const members = new Map<string, string>();

	// A client bound to the binding's server, with the token read now; null when the binding no longer matches.
	async function session(binding: PublicApiBinding): Promise<{ client: MulticaReadClient; tokenKey: string } | null> {
		const connection = await options.connection(binding);
		if (!connection || connection.server.key !== binding.serverKey || connection.credentialSource === "page") return null;
		const api = validateMulticaServerUrl(connection.server.config.apiUrl);
		if (!api.ok || api.origin !== binding.origin) return null;
		let token: string;
		try {
			const resolved = await options.credentials.resolve(connection.server, connection.credentialSource, connection.consentGranted);
			if (!resolved.ok) return null;
			token = resolved.token;
		} catch {
			return null;
		}
		let budget = budgets.get(binding.serverKey);
		if (!budget) {
			budget = createReadBudget();
			budgets.set(binding.serverKey, budget);
		}
		const client = createMulticaReadClient({
			budget,
			transport: createFetchTransport({ apiOrigin: api.origin, getToken: () => token, fetch: options.fetch, now }),
		});
		const tokenKey = createHash("sha256").update(`${binding.serverKey}\n${api.origin}\n${token}`).digest("hex");
		return { client, tokenKey };
	}

	const workspace = (binding: PublicApiBinding) => ({ id: binding.workspaceId });
	const okData = (result: ReadResult) => (result.ok ? result.data : undefined);

	return {
		async observeIssue(binding, issueId) {
			const open = await session(binding);
			if (!open) return null;
			const read = await open.client.getIssue(workspace(binding), issueId);
			if (!read.ok) return read.kind === "not_found" ? { issue: null, runs: [] } : null;
			const issue = projectObservedIssue(read.data, binding.workspaceId);
			if (!issue || issue.id.toLowerCase() !== issueId.toLowerCase() || issue.workspaceId !== binding.workspaceId) return null;
			const runs = await open.client.taskRuns(workspace(binding), issue.id);
			if (!runs.ok) return null;
			const nowIso = new Date(now()).toISOString();
			return {
				issue,
				runs: listItems(okData(runs), "tasks")
					.map((raw) => projectRun(raw, binding.workspaceId, nowIso))
					.filter((run) => run !== null && run.issueId === issue.id && run.workspaceId === binding.workspaceId) as RolePlanIssueObservation["runs"],
			};
		},
		async listChildren(binding, parentIssueId) {
			const open = await session(binding);
			if (!open) return null;
			const read = await open.client.children(workspace(binding), parentIssueId);
			if (!read.ok) return null;
			// Multica answers `{ issues: [...] }`; any other shape is an error, never an empty list.
			const data = read.data as { issues?: unknown } | null;
			if (typeof data !== "object" || data === null || Array.isArray(data) || !Array.isArray(data.issues)) return null;
			const raw: unknown[] = data.issues;
			const children = raw.map((item) => projectObservedIssue(item, binding.workspaceId));
			// A child that cannot be read in full makes the list inconclusive, never shorter.
			if (children.some((child) => child === null)) return null;
			return children as RolePlanObservedIssue[];
		},
		async actingMember(binding) {
			const open = await session(binding);
			if (!open) return null;
			const known = members.get(open.tokenKey);
			if (known) return known;
			const read = await open.client.me();
			if (!read.ok || typeof read.data !== "object" || read.data === null) return null;
			const id = (read.data as { id?: unknown }).id;
			if (typeof id !== "string" || id.length === 0 || id.length > 80) return null;
			if (members.size >= MAX_MEMBERS) members.clear();
			members.set(open.tokenKey, id);
			return id;
		},
	};
}
