// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import contract from "../../../test/contracts/multica-app-api-writes-v1.json";
import { resolveMulticaServer } from "../shared/multica";
import { buildActionRecord, type MulticaActionRecord } from "../shared/multica-action-log";
import type { MulticaCredentials } from "./multica-credentials";
import { MULTICA_WRITE_ALLOW_LIST, createMulticaWriteClient, type MulticaWriteClientOptions } from "./multica-write-client";

const TOKEN = "mul_CONTRACTcredential";
const AGENT = contract.child.request.body.assignee_id;
const PARENT = contract.parent.response.id;
const CHILD = contract.child.response.id;
const TASK = contract.cancel.response.id;

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function setup(replies: Reply[], overrides: Partial<MulticaWriteClientOptions> = {}) {
	const server = resolveMulticaServer({ mode: "local", customUrl: "http://contract.local", apiUrl: "http://contract.local" })!;
	const sent: { method: string; path: string; headers: Headers; body: unknown }[] = [];
	const records: MulticaActionRecord[] = [];
	const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe(server.config.apiUrl);
		expect(init?.redirect).toBe("manual");
		sent.push({ method: String(init?.method), path: url.pathname, headers: new Headers(init?.headers), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
		const reply = replies.shift();
		if (!reply) throw new Error("unexpected request");
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json", ...reply.headers } });
	});
	const credentials: Pick<MulticaCredentials, "resolve"> = {
		resolve: vi.fn(async (_server, source, consent) => (source === "profile" && !consent ? { ok: false as const, reason: "no_consent" as const } : { ok: true as const, token: TOKEN })),
	};
	const client = createMulticaWriteClient({
		server,
		workspaceId: contract.workspace_id,
		credentialSource: "profile",
		consentGranted: true,
		credentials,
		actionLog: { record: async (input) => void records.push(buildActionRecord(input, String(records.length), new Date(0))) },
		fetch,
		...overrides,
	});
	return { client, sent, records, fetch, credentials, server };
}

function allowed(method: string, path: string): boolean {
	return Object.values(MULTICA_WRITE_ALLOW_LIST).some(
		(entry) => entry.method === method && new RegExp(`^${entry.pathTemplate.replace(/\{[A-Za-z]+\}/g, "[0-9a-f-]{36}")}$`).test(path),
	);
}

describe("Multica App API write contract", () => {
	it("creates a plan parent and child, comments with /note and @mention, and cancels a run exactly as the pinned handlers expect", async () => {
		const { client, sent, records } = setup([
			{ status: contract.parent.status, body: contract.parent.response },
			{ status: contract.child.status, body: contract.child.response },
			{ status: contract.comments.note.status, body: contract.comments.note.response },
			{ status: contract.comments.mention.status, body: contract.comments.mention.response },
			{ status: contract.comments.mention.replay.status, body: contract.comments.mention.response, headers: contract.comments.mention.replay.headers },
			{ status: contract.cancel.status, body: contract.cancel.response },
		]);

		const parent = await client.createIssue({ title: "Plan: ship the release", description: "Plan created from AO.", status: "todo", priority: "medium" });
		expect(parent).toMatchObject({ ok: true, data: { id: PARENT, identifier: "MUL-41", parentIssueId: null, runOutcome: null } });

		const child = await client.createIssue({
			title: "Write the release notes",
			status: "todo",
			assignee: { type: "agent", id: AGENT },
			parentIssueId: PARENT,
			projectId: contract.child.request.body.project_id,
			stage: 2,
		});
		expect(child).toMatchObject({
			ok: true,
			data: { id: CHILD, parentIssueId: PARENT, stage: 2, assigneeType: "agent", assigneeId: AGENT, runOutcome: { targetType: "agent", targetId: AGENT, status: "queued", reasonCode: null } },
		});

		expect(await client.createComment({ kind: "note", issueId: PARENT, content: "Plan started: 1 child." })).toMatchObject({ ok: true, data: { issueId: PARENT, replayed: false } });
		const mention = { kind: "mention" as const, issueId: CHILD, target: { type: "agent" as const, id: AGENT, label: "Release writer" }, content: "Please continue.", idempotencyKey: contract.comments.mention.request.idempotency_key };
		expect(await client.createComment(mention)).toMatchObject({ ok: true, data: { triggerOutcomes: [{ targetType: "agent", targetId: AGENT, status: "queued" }] } });
		expect(await client.createComment(mention)).toMatchObject({ ok: true, data: { replayed: true } });
		expect(await client.cancelTask({ issueId: CHILD, taskId: TASK })).toEqual({ ok: true, data: { id: TASK, issueId: CHILD, status: "cancelled" } });

		const expected = [contract.parent.request, contract.child.request, contract.comments.note.request, contract.comments.mention.request, contract.comments.mention.request, contract.cancel.request];
		expect(sent.map(({ method, path, body }) => ({ method, path, body }))).toEqual(expected.map(({ method, path, ...rest }) => ({ method, path, body: "body" in rest ? rest.body : undefined })));
		for (const request of sent) {
			expect(allowed(request.method, request.path)).toBe(true);
			expect(request.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
			expect(request.headers.get("X-Workspace-ID")).toBe(contract.workspace_id);
		}
		expect(sent[3].headers.get("Idempotency-Key")).toBe("plan-7-mention-1");
		expect(sent[5].headers.get("Content-Type")).toBeNull();

		expect(records.map((record) => [record.kind, record.request?.path, record.result?.ok, record.issueId])).toEqual([
			["issue_create", "/api/issues", true, PARENT],
			["issue_create", "/api/issues", true, CHILD],
			["note_comment", "/api/issues/{id}/comments", true, PARENT],
			["comment_create", "/api/issues/{id}/comments", true, CHILD],
			["comment_create", "/api/issues/{id}/comments", true, CHILD],
			["task_cancel", "/api/issues/{id}/tasks/{taskId}/cancel", true, CHILD],
		]);
		expect(records[1].request?.fields).toMatchObject({ parent_issue_id: PARENT, stage: 2, assignee_id: AGENT });
		const logged = JSON.stringify(records);
		expect(logged).not.toContain(TOKEN);
		expect(logged).not.toContain("Plan created from AO.");
		expect(logged).not.toContain("Please continue.");
	});

	it("reports Multica's active duplicate and the issue it points at", async () => {
		const { client } = setup([{ status: contract.duplicate.status, body: contract.duplicate.response }]);
		expect(await client.createIssue({ title: "Plan: ship the release" })).toEqual({ ok: false, kind: "duplicate", status: 409, duplicateIssueId: PARENT });
	});

	it("maps a missing task to not_found", async () => {
		const { client } = setup([{ status: contract.cancel.not_found.status, body: contract.cancel.not_found.response }], { planIssueIds: [CHILD] });
		expect(await client.cancelTask({ issueId: CHILD, taskId: TASK })).toEqual({ ok: false, kind: "not_found", status: 404 });
	});
});

describe("Multica write client guardrails", () => {
	it("refuses writes on issues and mention targets outside the plan without sending", async () => {
		const { client, fetch, records } = setup([], { planIssueIds: [PARENT] });
		const stranger = "b0000000-0000-4000-8000-00000000000b";
		const results = await Promise.all([
			client.createIssue({ title: "Child", parentIssueId: stranger }),
			client.createComment({ kind: "plain", issueId: stranger, content: "hi" }),
			client.cancelTask({ issueId: stranger, taskId: TASK }),
			client.createComment({ kind: "mention", issueId: PARENT, target: { type: "agent", id: AGENT, label: "Writer" }, content: "go" }),
			client.createComment({ kind: "plain", issueId: PARENT, content: `[@x](mention://agent/${AGENT}) go` }),
			client.createComment({ kind: "plain", issueId: PARENT, content: "/note quiet" }),
			client.createIssue({ title: "Plan", stage: 0 }),
			client.createIssue({ title: `Leak ${TOKEN}` }),
		]);
		expect(results.every((result) => !result.ok && result.kind === "refused")).toBe(true);
		expect(fetch).not.toHaveBeenCalled();
		expect(records).toHaveLength(results.length);
		expect(records.every((record) => record.result?.code === "refused")).toBe(true);
	});

	it("uses only a consented or pasted token, never the page sign-in", async () => {
		const page = setup([], { credentialSource: "page" });
		expect(await page.client.createIssue({ title: "Plan" })).toEqual({ ok: false, kind: "no_credential", credential: "page_only" });
		expect(page.credentials.resolve).not.toHaveBeenCalled();

		const unconsented = setup([], { consentGranted: false });
		expect(await unconsented.client.createIssue({ title: "Plan" })).toEqual({ ok: false, kind: "no_credential", credential: "no_consent" });
		expect(unconsented.fetch).not.toHaveBeenCalled();
		expect(unconsented.records[0]).toMatchObject({ kind: "issue_create", result: { ok: false, code: "no_credential:no_consent" } });
	});

	it("does not follow redirects and backs off after a rate limit", async () => {
		const { client, fetch } = setup([
			{ status: 302, headers: { Location: "http://elsewhere.example/api/issues" } },
			{ status: 429, body: { error: "slow down" }, headers: { "Retry-After": "30" } },
		]);
		expect(await client.createIssue({ title: "Plan" })).toEqual({ ok: false, kind: "redirect", status: 302 });
		expect(await client.createIssue({ title: "Plan" })).toMatchObject({ ok: false, kind: "rate_limited", retryAfterMs: 30_000 });
		expect(await client.createIssue({ title: "Plan" })).toMatchObject({ ok: false, kind: "rate_limited" });
		expect(fetch).toHaveBeenCalledTimes(2);
	});
});
