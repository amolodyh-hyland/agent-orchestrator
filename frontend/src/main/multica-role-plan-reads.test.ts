import { describe, expect, it } from "vitest";
import { resolveMulticaServer } from "../shared/multica";
import { createMulticaRolePlanReads, finalComment, squadAgents, type RolePlanConnection } from "./multica-role-plan-reads";
import type { FetchLike } from "./multica-read-client";

const WS = "11111111-1111-4111-8111-111111111111";
const ISSUE = "22222222-2222-4222-8222-222222222222";
const CHILD = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";
const ME = "55555555-5555-4555-8555-555555555555";
const server = resolveMulticaServer({ mode: "local", customUrl: "http://127.0.0.1:3000", apiUrl: "http://127.0.0.1:8080" })!;
const binding = { serverKey: server.key, origin: "http://127.0.0.1:8080", workspaceId: WS };

const issue = (id: string, extra: Record<string, unknown> = {}) => ({
	id, workspace_id: WS, identifier: "MUL-1", title: "Build", status: "todo", assignee_type: "agent", assignee_id: AGENT,
	parent_issue_id: null, creator_type: "member", creator_id: ME, created_at: "2026-01-01T00:00:00Z", ...extra,
});

function harness(routes: Record<string, { status: number; body: unknown }>, connection: RolePlanConnection | null = { server, credentialSource: "profile", consentGranted: true }) {
	const calls: { url: string; headers: Record<string, string> }[] = [];
	let resolves = 0;
	const fetch: FetchLike = async (url, init) => {
		calls.push({ url, headers: init.headers });
		const route = routes[new URL(url).pathname] ?? { status: 404, body: {} };
		return { status: route.status, headers: { get: () => null }, text: async () => JSON.stringify(route.body) };
	};
	const reads = createMulticaRolePlanReads({
		connection: async () => connection,
		credentials: {
			resolve: async (_server, source, consent) => {
				resolves += 1;
				return source === "profile" && consent ? { ok: true, token: "mul_token" } : { ok: false, reason: "no_consent" as const };
			},
		},
		fetch,
	});
	return { reads, calls, resolves: () => resolves };
}

describe("role plan reads", () => {
	it("observes an issue with its creator and only its own runs, with the consented token", async () => {
		const { reads, calls } = harness({
			[`/api/issues/${ISSUE}`]: { status: 200, body: issue(ISSUE) },
			[`/api/issues/${ISSUE}/task-runs`]: { status: 200, body: { tasks: [
				{ id: "66666666-6666-4666-8666-666666666666", issue_id: ISSUE, agent_id: AGENT, workspace_id: WS, status: "running" },
				{ id: "77777777-7777-4777-8777-777777777777", issue_id: CHILD, agent_id: AGENT, workspace_id: WS, status: "running" },
			] } },
		});
		const seen = await reads.observeIssue(binding, ISSUE);
		expect(seen?.issue).toMatchObject({ id: ISSUE, creatorType: "member", creatorId: ME, createdAt: "2026-01-01T00:00:00Z" });
		expect(seen?.runs.map((run) => run.id)).toEqual(["66666666-6666-4666-8666-666666666666"]);
		expect(calls[0].headers).toMatchObject({ Authorization: "Bearer mul_token", "X-Workspace-ID": WS });
		expect(calls.every((call) => call.url.startsWith("http://127.0.0.1:8080/api/"))).toBe(true);
	});

	it("reports a deleted issue as gone but any other failure, a foreign issue or a missing creator as unknown", async () => {
		expect(await harness({}).reads.observeIssue(binding, ISSUE)).toEqual({ issue: null, runs: [] });
		expect(await harness({ [`/api/issues/${ISSUE}`]: { status: 500, body: {} } }).reads.observeIssue(binding, ISSUE)).toBeNull();
		expect(await harness({ [`/api/issues/${ISSUE}`]: { status: 200, body: issue(CHILD) } }).reads.observeIssue(binding, ISSUE)).toBeNull();
		expect(await harness({ [`/api/issues/${ISSUE}`]: { status: 200, body: issue(ISSUE, { workspace_id: ME }) } }).reads.observeIssue(binding, ISSUE)).toBeNull();
		expect(await harness({ [`/api/issues/${ISSUE}`]: { status: 200, body: issue(ISSUE, { creator_id: undefined }) } }).reads.observeIssue(binding, ISSUE)).toBeNull();
	});

	it("lists children, and treats an unreadable child as an inconclusive list", async () => {
		const parent = { parent_issue_id: ISSUE };
		const ok = harness({ [`/api/issues/${ISSUE}/children`]: { status: 200, body: { issues: [issue(CHILD, parent)] } } });
		expect((await ok.reads.listChildren(binding, ISSUE))?.map((child) => [child.id, child.parentIssueId, child.creatorId])).toEqual([[CHILD, ISSUE, ME]]);
		const partial = harness({ [`/api/issues/${ISSUE}/children`]: { status: 200, body: { issues: [issue(CHILD, parent), { id: "x" }] } } });
		expect(await partial.reads.listChildren(binding, ISSUE)).toBeNull();
		expect(await harness({ [`/api/issues/${ISSUE}/children`]: { status: 503, body: {} } }).reads.listChildren(binding, ISSUE)).toBeNull();
		expect(await harness({ [`/api/issues/${ISSUE}/children`]: { status: 200, body: { issues: [] } } }).reads.listChildren(binding, ISSUE)).toEqual([]);
	});

	it("treats an unexpected children response shape as an error, never as an empty list", async () => {
		for (const body of [{}, { children: [] }, { issues: null }, { issues: {} }, [], null, "issues"]) {
			expect(await harness({ [`/api/issues/${ISSUE}/children`]: { status: 200, body } }).reads.listChildren(binding, ISSUE)).toBeNull();
		}
	});

	it("reads the acting member once per credential", async () => {
		const { reads, calls } = harness({ "/api/me": { status: 200, body: { id: ME } } });
		expect(await reads.actingMember(binding)).toBe(ME);
		expect(await reads.actingMember(binding)).toBe(ME);
		expect(calls.filter((call) => call.url.endsWith("/api/me"))).toHaveLength(1);
		expect(await harness({ "/api/me": { status: 401, body: {} } }).reads.actingMember(binding)).toBeNull();
	});

	it("reads nothing without consent, for a page-only server, or when the binding points elsewhere", async () => {
		const routes = { "/api/me": { status: 200, body: { id: ME } } };
		for (const connection of [
			null,
			{ server, credentialSource: "profile" as const, consentGranted: false },
			{ server, credentialSource: "page" as const, consentGranted: true },
		]) {
			const { reads, calls } = harness(routes, connection);
			expect(await reads.actingMember(binding)).toBeNull();
			expect(calls).toHaveLength(0);
		}
		const { reads, calls, resolves } = harness(routes);
		expect(await reads.actingMember({ ...binding, origin: "http://127.0.0.1:9090" })).toBeNull();
		expect(await reads.actingMember({ ...binding, serverKey: "cloud" })).toBeNull();
		expect(calls).toHaveLength(0);
		expect(resolves()).toBe(0);
	});

	describe("step results", () => {
		const step = { targetType: "agent" as const, targetId: AGENT, since: "2026-01-01T00:00:10.500Z" };
		const comment = (n: number, extra: Record<string, unknown> = {}) => ({
			id: `c0000000-0000-4000-8000-00000000000${n}`, issue_id: ISSUE, author_type: "agent", author_id: AGENT, content: `Note ${n}`, type: "comment",
			created_at: `2026-01-01T00:00:1${n}Z`, deleted_at: null, ...extra,
		});

		it("picks the target agent's newest live comment since the step started", () => {
			expect(finalComment([comment(1), comment(3), comment(2)], ISSUE, step)).toEqual({ id: comment(3).id, content: "Note 3" });
			expect(finalComment([
				comment(1), comment(2, { author_id: ME }), comment(3, { author_type: "member" }), comment(4, { type: "status_change" }), comment(5, { deleted_at: "2026-01-01T00:01:00Z" }),
			], ISSUE, step)).toEqual({ id: comment(1).id, content: "Note 1" });
			expect(finalComment([comment(0, { created_at: "2026-01-01T00:00:09Z" })], ISSUE, step)).toBeNull();
		});

		it("counts a squad step's comment only from an agent member of that squad", () => {
			const squad = { ...step, targetType: "squad" as const, targetId: CHILD };
			expect(finalComment([comment(1), comment(2, { author_id: ME })], ISSUE, squad, new Set([AGENT]))).toEqual({ id: comment(1).id, content: "Note 1" });
			expect(finalComment([comment(1), comment(2, { author_id: ME })], ISSUE, squad)).toBeNull();
			const member = (extra: Record<string, unknown>) => ({ id: "m1", squad_id: CHILD, member_type: "agent", member_id: AGENT, role: "member", ...extra });
			expect(squadAgents([member({}), member({ member_type: "member", member_id: ME })], CHILD)).toEqual(new Set([AGENT]));
			expect(squadAgents([member({ squad_id: ISSUE })], CHILD)).toBeNull();
			expect(squadAgents([member({ member_id: "x" })], CHILD)).toBeNull();
			expect(squadAgents({ members: [] }, CHILD)).toBeNull();
		});

		it("treats a foreign or malformed comment list as unreadable", () => {
			expect(finalComment({ comments: [] }, ISSUE, step)).toBeUndefined();
			expect(finalComment([comment(1, { issue_id: CHILD })], ISSUE, step)).toBeUndefined();
			expect(finalComment([comment(1, { id: "1" })], ISSUE, step)).toBeUndefined();
			expect(finalComment([comment(1, { content: 7 })], ISSUE, step)).toBeUndefined();
		});

		it("reads the final comment and pull requests, and nothing while either read fails", async () => {
			const routes = {
				[`/api/issues/${ISSUE}/comments`]: { status: 200, body: [comment(1)] },
				[`/api/issues/${ISSUE}/pull-requests`]: { status: 200, body: { pull_requests: [{ html_url: "https://github.com/acme/app/pull/3", state: "merged" }] } },
			};
			const { reads, calls } = harness(routes);
			expect(await reads.stepResult(binding, ISSUE, step)).toEqual({ comment: { id: comment(1).id, content: "Note 1" }, pullRequests: [{ url: "https://github.com/acme/app/pull/3", state: "merged" }] });
			expect(calls.map((c) => new URL(c.url).pathname + new URL(c.url).search).sort()).toEqual([`/api/issues/${ISSUE}/comments?recent=10`, `/api/issues/${ISSUE}/pull-requests`]);
			expect(await harness({ ...routes, [`/api/issues/${ISSUE}/pull-requests`]: { status: 500, body: {} } }).reads.stepResult(binding, ISSUE, step)).toBeNull();
			expect(await harness({ ...routes, [`/api/issues/${ISSUE}/comments`]: { status: 200, body: {} } }).reads.stepResult(binding, ISSUE, step)).toBeNull();
			expect(await harness(routes, null).reads.stepResult(binding, ISSUE, step)).toBeNull();
		});

		it("reads a squad step's members and nothing while they cannot be read", async () => {
			const squad = { ...step, targetType: "squad" as const, targetId: CHILD };
			const routes = {
				[`/api/issues/${ISSUE}/comments`]: { status: 200, body: [comment(1), comment(2, { author_id: ME })] },
				[`/api/issues/${ISSUE}/pull-requests`]: { status: 200, body: { pull_requests: [] } },
				[`/api/squads/${CHILD}/members`]: { status: 200, body: [{ id: "m1", squad_id: CHILD, member_type: "agent", member_id: AGENT, role: "member" }] },
			};
			const { reads, calls } = harness(routes);
			expect(await reads.stepResult(binding, ISSUE, squad)).toEqual({ comment: { id: comment(1).id, content: "Note 1" }, pullRequests: [] });
			expect(calls.map((c) => new URL(c.url).pathname)).toContain(`/api/squads/${CHILD}/members`);
			expect(await harness({ ...routes, [`/api/squads/${CHILD}/members`]: { status: 500, body: {} } }).reads.stepResult(binding, ISSUE, squad)).toBeNull();
			expect(await harness({ ...routes, [`/api/squads/${CHILD}/members`]: { status: 200, body: {} } }).reads.stepResult(binding, ISSUE, squad)).toBeNull();
		});
	});
});
