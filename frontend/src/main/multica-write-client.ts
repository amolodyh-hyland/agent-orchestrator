import { validateMulticaServerUrl, type MulticaServer } from "../shared/multica";
import type { MulticaCredentialSource } from "../shared/multica-awareness";
import { MULTICA_ACTION_ACTORS, type MulticaActionActor, type MulticaActionInput, type MulticaActionKind, type MulticaActionScalar } from "../shared/multica-action-log";
import { normalizeToken, type CredentialFailure, type MulticaCredentials } from "./multica-credentials";
import { parseRetryAfter } from "./multica-read-client";

// The only module that sends Multica App API writes for orchestration plans.
// Three POSTs are possible and nothing else can be built: create an issue,
// comment on an issue AO created, and cancel a run on an issue AO created. The
// token is the server's consented CLI profile or pasted token, sent only to the
// server's API origin without following redirects. Assignees and mentions are
// limited to the agents and squads the caller says the user confirmed, and a
// response that names another workspace, parent or issue is rejected. Every
// attempt, refused or sent, is written to the action log without bodies.

export type MulticaWriteKind = "create_issue" | "create_comment" | "cancel_task";

export type MulticaWriteAllowEntry = { method: "POST"; pathTemplate: string; bodyFields: readonly string[] };

/** Exactly what the write client may send (orchestration design, unit U1). */
export const MULTICA_WRITE_ALLOW_LIST: Record<MulticaWriteKind, MulticaWriteAllowEntry> = {
	create_issue: {
		method: "POST",
		pathTemplate: "/api/issues",
		bodyFields: ["title", "description", "status", "priority", "assignee_type", "assignee_id", "parent_issue_id", "project_id", "stage"],
	},
	create_comment: { method: "POST", pathTemplate: "/api/issues/{id}/comments", bodyFields: ["content"] },
	cancel_task: { method: "POST", pathTemplate: "/api/issues/{id}/tasks/{taskId}/cancel", bodyFields: [] },
};

export const MULTICA_WRITE_TIMEOUT_MS = 15_000;
export const MULTICA_WRITE_TITLE_MAX = 500;
export const MULTICA_WRITE_TEXT_MAX = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_LABEL = 100;
const MAX_IDEMPOTENCY_KEY = 255;

export const MULTICA_ISSUE_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
export type MulticaIssuePriority = (typeof MULTICA_ISSUE_PRIORITIES)[number];

export type MulticaWriteFailureKind =
	| "refused"
	| "no_credential"
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "invalid"
	| "duplicate"
	| "conflict"
	| "rate_limited"
	| "server_error"
	| "redirect"
	| "bad_response"
	| "timeout"
	| "unreachable";

export type MulticaWriteFailure = {
	ok: false;
	kind: MulticaWriteFailureKind;
	status?: number;
	retryAfterMs?: number;
	credential?: CredentialFailure;
	/** The existing open issue when Multica refused a duplicate create. */
	duplicateIssueId?: string;
};

export type MulticaWriteResult<T> = { ok: true; data: T } | MulticaWriteFailure;

export type MulticaPlanTarget = { type: "agent" | "squad"; id: string };

export type CreateIssueInput = {
	title: string;
	description?: string;
	status?: string;
	priority?: MulticaIssuePriority;
	/** Must be one of the confirmed plan targets. */
	assignee?: MulticaPlanTarget;
	/** Must be an issue this plan created; omitted for the plan's parent issue. */
	parentIssueId?: string;
	projectId?: string;
	stage?: number;
};

export type MulticaRunOutcome = { targetType: string; targetId: string; status: string; reasonCode: string | null };

export type CreatedIssue = {
	id: string;
	workspaceId: string;
	identifier: string;
	status: string;
	revision: number;
	parentIssueId: string | null;
	projectId: string | null;
	stage: number | null;
	assigneeType: string | null;
	assigneeId: string | null;
	runOutcome: MulticaRunOutcome | null;
};

type CommentBase = { issueId: string; content: string; idempotencyKey?: string };
export type CreateCommentInput =
	| (CommentBase & { kind: "plain" })
	/** Sent as `/note …`; Multica never starts an agent run for it. */
	| (CommentBase & { kind: "note" })
	| (CommentBase & { kind: "mention"; target: MulticaPlanTarget & { label: string } });

export type CreatedComment = {
	id: string;
	issueId: string;
	type: string;
	/** True when Multica answered an `Idempotency-Key` replay instead of creating a comment. */
	replayed: boolean;
	triggerOutcomes: MulticaRunOutcome[];
};

export type CancelTaskInput = { issueId: string; taskId: string };
export type CancelledTask = { id: string; issueId: string; status: string };

export type MulticaWriteClientOptions = {
	server: MulticaServer;
	workspaceId: string;
	credentialSource: MulticaCredentialSource;
	consentGranted: boolean;
	credentials: Pick<MulticaCredentials, "resolve">;
	actionLog: { record: (input: MulticaActionInput) => Promise<void> };
	fetch?: typeof globalThis.fetch;
	/** Who caused the writes, as recorded in the action log. */
	actor: MulticaActionActor;
	/** The agents and squads the user confirmed for this plan: the only possible assignees and mention targets. */
	confirmedTargets: Iterable<MulticaPlanTarget>;
	/** Issues of a plan created before this client existed (for example after a restart). */
	planIssueIds?: Iterable<string>;
	timeoutMs?: number;
	now?: () => number;
};

export type MulticaWriteClient = {
	createIssue: (input: CreateIssueInput) => Promise<MulticaWriteResult<CreatedIssue>>;
	createComment: (input: CreateCommentInput) => Promise<MulticaWriteResult<CreatedComment>>;
	cancelTask: (input: CancelTaskInput) => Promise<MulticaWriteResult<CancelledTask>>;
	isPlanIssue: (issueId: string) => boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]+$/;
const MENTION_LINK = /mention:\/\//i;
const NOTE_PREFIX = /^\s*\/note(?:\s|$)/i;
const SECRET = /(?:mul|mcn|mdt|mat|mpi|mpc)_[A-Za-z0-9_-]{8,}/;

class Refused extends Error {}

function refuse(reason: string): never {
	throw new Refused(reason);
}

function uuid(value: unknown): string {
	if (typeof value !== "string" || !UUID.test(value)) refuse("invalid id");
	return value.toLowerCase();
}

function text(value: unknown, max: number): string {
	if (typeof value !== "string") refuse("invalid text");
	const trimmed = value.trim();
	if (trimmed === "" || trimmed.length > max || trimmed.includes("\u0000") || SECRET.test(trimmed)) refuse("invalid text");
	return trimmed;
}

function body(value: unknown): string {
	const result = text(value, MULTICA_WRITE_TEXT_MAX);
	if (MENTION_LINK.test(result)) refuse("mentions are only built by the client");
	return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function outcomes(value: unknown): MulticaRunOutcome[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => (isRecord(entry) ? (outcome(entry) ?? []) : []));
}

function outcome(value: unknown): MulticaRunOutcome | null {
	if (!isRecord(value) || typeof value.target_type !== "string" || typeof value.target_id !== "string" || typeof value.status !== "string") return null;
	return { targetType: value.target_type, targetId: value.target_id, status: value.status, reasonCode: optionalString(value.reason_code) };
}

function projectIssue(value: unknown, expectedWorkspaceId: string, payload: Record<string, unknown>): CreatedIssue | null {
	if (!isRecord(value)) return null;
	const { id, workspace_id: workspaceId, identifier, status, revision } = value;
	if (typeof id !== "string" || !UUID.test(id) || typeof workspaceId !== "string" || !UUID.test(workspaceId)) return null;
	if (typeof identifier !== "string" || typeof status !== "string" || typeof revision !== "number" || !Number.isSafeInteger(revision)) return null;
	if (workspaceId.toLowerCase() !== expectedWorkspaceId) return null;
	const echoed = (field: string) => (optionalString(value[field])?.toLowerCase() ?? null) === ((payload[field] as string | undefined)?.toLowerCase() ?? null);
	if (!echoed("parent_issue_id") || (payload.assignee_id !== undefined && !echoed("assignee_id")) || (payload.project_id !== undefined && !echoed("project_id"))) return null;
	return {
		id,
		workspaceId,
		identifier,
		status,
		revision,
		parentIssueId: optionalString(value.parent_issue_id),
		projectId: optionalString(value.project_id),
		stage: typeof value.stage === "number" && Number.isSafeInteger(value.stage) ? value.stage : null,
		assigneeType: optionalString(value.assignee_type),
		assigneeId: optionalString(value.assignee_id),
		runOutcome: outcome(value.run_outcome),
	};
}

function projectComment(value: unknown, replayed: boolean, issueId: string): CreatedComment | null {
	if (!isRecord(value) || typeof value.id !== "string" || !UUID.test(value.id) || typeof value.issue_id !== "string" || value.issue_id.toLowerCase() !== issueId || typeof value.type !== "string") return null;
	return { id: value.id, issueId: value.issue_id, type: value.type, replayed, triggerOutcomes: outcomes(value.trigger_outcomes) };
}

function projectTask(value: unknown, issueId: string, taskId: string): CancelledTask | null {
	if (!isRecord(value) || typeof value.id !== "string" || value.id.toLowerCase() !== taskId || typeof value.issue_id !== "string" || value.issue_id.toLowerCase() !== issueId || typeof value.status !== "string") return null;
	return { id: value.id, issueId: value.issue_id, status: value.status };
}

function failureForStatus(status: number): MulticaWriteFailureKind {
	if (status === 401) return "unauthorized";
	if (status === 403) return "forbidden";
	if (status === 404) return "not_found";
	if (status === 409) return "conflict";
	if (status === 400 || status === 413 || status === 422) return "invalid";
	if (status >= 500) return "server_error";
	return "bad_response";
}

type Prepared = {
	kind: MulticaWriteKind;
	logKind: MulticaActionKind;
	path: string;
	payload: Record<string, unknown> | null;
	issueId?: string;
	title?: string;
	idempotencyKey?: string;
	logFields: Record<string, MulticaActionScalar | undefined>;
};

type Sent = { status: number; json: unknown; replayed: boolean };

export function createMulticaWriteClient(options: MulticaWriteClientOptions): MulticaWriteClient {
	const apiOrigin = validateMulticaServerUrl(options.server.config.apiUrl);
	if (!apiOrigin.ok) throw new Error("Invalid Multica connection");
	const origin = apiOrigin.origin;
	const workspaceId = uuid(options.workspaceId);
	const fetchRequest = options.fetch ?? globalThis.fetch;
	const now = options.now ?? Date.now;
	const actor = options.actor;
	if (!(MULTICA_ACTION_ACTORS as readonly unknown[]).includes(actor)) throw new Error("Invalid actor");
	const planIssues = new Set([...(options.planIssueIds ?? [])].map(uuid));
	const targetKey = (target: MulticaPlanTarget) => `${target.type}:${target.id.toLowerCase()}`;
	const confirmedTargets = new Set(
		[...options.confirmedTargets].map((target) => {
			if (target?.type !== "agent" && target?.type !== "squad") throw new Error("Invalid plan target");
			return targetKey({ type: target.type, id: uuid(target.id) });
		}),
	);
	let blockedUntil = 0;

	const log = (prepared: Pick<Prepared, "logKind" | "kind" | "issueId" | "title" | "idempotencyKey" | "logFields">, result: { ok: boolean; code?: string; httpStatus?: number }, identifier?: string): void => {
		void options.actionLog
			.record({
				kind: prepared.logKind,
				direction: "ao_to_multica",
				actor,
				serverKey: options.server.key,
				workspaceId,
				...(prepared.issueId ? { issueId: prepared.issueId } : {}),
				...(identifier ? { identifier } : {}),
				...(prepared.title ? { title: prepared.title } : {}),
				...(prepared.idempotencyKey ? { clientRequestId: prepared.idempotencyKey } : {}),
				request: { method: "POST", path: MULTICA_WRITE_ALLOW_LIST[prepared.kind].pathTemplate, fields: prepared.logFields },
				result,
			})
			.catch(() => undefined);
	};

	async function send(prepared: Prepared): Promise<Sent | MulticaWriteFailure> {
		if (blockedUntil > now()) return { ok: false, kind: "rate_limited", retryAfterMs: blockedUntil - now() };
		if (options.credentialSource === "page") return { ok: false, kind: "no_credential", credential: "page_only" };
		let token: string;
		try {
			const credential = await options.credentials.resolve(options.server, options.credentialSource, options.consentGranted);
			if (!credential.ok) return { ok: false, kind: "no_credential", credential: credential.reason };
			const normalized = normalizeToken(credential.token);
			if (!normalized) return { ok: false, kind: "no_credential", credential: "no_token" };
			token = normalized;
		} catch {
			return { ok: false, kind: "no_credential", credential: "unavailable" };
		}
		const serialized = prepared.payload === null ? undefined : JSON.stringify(prepared.payload);
		if (serialized?.includes(token)) return { ok: false, kind: "refused" };
		const url = new URL(prepared.path, origin);
		if (url.origin !== origin || url.pathname !== prepared.path) return { ok: false, kind: "refused" };
		const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${token}`, "X-Workspace-ID": workspaceId };
		if (serialized !== undefined) headers["Content-Type"] = "application/json";
		if (prepared.idempotencyKey) headers["Idempotency-Key"] = prepared.idempotencyKey;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? MULTICA_WRITE_TIMEOUT_MS);
		let received = false;
		try {
			const response = await fetchRequest(url.href, {
				method: "POST",
				headers,
				redirect: "manual",
				credentials: "omit",
				signal: controller.signal,
				...(serialized === undefined ? {} : { body: serialized }),
			});
			received = true;
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				return { ok: false, kind: "redirect", status: response.status };
			}
			if (response.status === 429) {
				const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now()) ?? 5000;
				blockedUntil = Math.max(blockedUntil, now() + retryAfterMs);
				await response.body?.cancel();
				return { ok: false, kind: "rate_limited", status: 429, retryAfterMs };
			}
			const raw = await response.text();
			if (raw.length > MAX_RESPONSE_BYTES) return { ok: false, kind: "bad_response", status: response.status };
			let json: unknown = null;
			try {
				json = raw === "" ? null : JSON.parse(raw);
			} catch {
				json = null;
			}
			return { status: response.status, json, replayed: response.headers.get("idempotent-replayed") === "true" };
		} catch {
			return { ok: false, kind: controller.signal.aborted ? "timeout" : received ? "bad_response" : "unreachable" };
		} finally {
			clearTimeout(timeout);
		}
	}

	async function run<T>(kind: MulticaWriteKind, logKind: MulticaActionKind, build: () => Prepared, accept: (sent: Sent, prepared: Prepared) => T | null, success: (sent: Sent) => boolean, after?: (data: T) => void, identifierOf?: (data: T) => string | undefined): Promise<MulticaWriteResult<T>> {
		let prepared: Prepared;
		try {
			prepared = build();
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			log({ kind, logKind, logFields: {} }, { ok: false, code: "refused" });
			return { ok: false, kind: "refused" };
		}
		const sent = await send(prepared);
		if ("ok" in sent) {
			log(prepared, { ok: false, code: sent.credential ? `no_credential:${sent.credential}` : sent.kind, ...(sent.status ? { httpStatus: sent.status } : {}) });
			return sent;
		}
		if (!success(sent)) {
			const existing = prepared.kind === "create_issue" && sent.status === 409 && isRecord(sent.json) && sent.json.code === "active_duplicate_issue" && isRecord(sent.json.issue) ? sent.json.issue.id : undefined;
			const failure: MulticaWriteFailure =
				typeof existing === "string" && UUID.test(existing)
					? { ok: false, kind: "duplicate", status: 409, duplicateIssueId: existing }
					: { ok: false, kind: failureForStatus(sent.status), status: sent.status };
			log(prepared, { ok: false, code: failure.kind, httpStatus: sent.status });
			return failure;
		}
		const data = accept(sent, prepared);
		if (data === null) {
			log(prepared, { ok: false, code: "bad_response", httpStatus: sent.status });
			return { ok: false, kind: "bad_response", status: sent.status };
		}
		after?.(data);
		log({ ...prepared, issueId: prepared.issueId ?? (isRecord(data) && typeof data.id === "string" ? data.id : undefined) }, { ok: true, httpStatus: sent.status }, identifierOf?.(data));
		return { ok: true, data };
	}

	const requirePlanIssue = (issueId: unknown): string => {
		const id = uuid(issueId);
		if (!planIssues.has(id)) refuse("issue was not created by this plan");
		return id;
	};

	return {
		isPlanIssue: (issueId) => typeof issueId === "string" && planIssues.has(issueId.toLowerCase()),

		createIssue: (input) =>
			run(
				"create_issue",
				"issue_create",
				() => {
					const payload: Record<string, unknown> = { title: text(input.title, MULTICA_WRITE_TITLE_MAX) };
					if (input.description !== undefined) payload.description = body(input.description);
					if (input.status !== undefined) {
						if (typeof input.status !== "string" || !STATUS_KEY.test(input.status)) refuse("invalid status");
						payload.status = input.status;
					}
					if (input.priority !== undefined) {
						if (!(MULTICA_ISSUE_PRIORITIES as readonly unknown[]).includes(input.priority)) refuse("invalid priority");
						payload.priority = input.priority;
					}
					if (input.assignee !== undefined) {
						const type = input.assignee?.type;
						if (type !== "agent" && type !== "squad") refuse("invalid assignee");
						const id = uuid(input.assignee.id);
						if (!confirmedTargets.has(targetKey({ type, id }))) refuse("assignee is not a confirmed plan target");
						payload.assignee_type = type;
						payload.assignee_id = id;
					}
					if (input.parentIssueId !== undefined) payload.parent_issue_id = requirePlanIssue(input.parentIssueId);
					if (input.projectId !== undefined) payload.project_id = uuid(input.projectId);
					if (input.stage !== undefined) {
						if (!Number.isSafeInteger(input.stage) || input.stage < 1 || input.stage > 2_147_483_647) refuse("invalid stage");
						payload.stage = input.stage;
					}
					const logFields: Record<string, MulticaActionScalar | undefined> = {};
					for (const field of MULTICA_WRITE_ALLOW_LIST.create_issue.bodyFields) if (field in payload) logFields[field] = payload[field] as MulticaActionScalar;
					return { kind: "create_issue", logKind: "issue_create", path: "/api/issues", payload, title: payload.title as string, logFields };
				},
				(sent, prepared) => projectIssue(sent.json, workspaceId, prepared.payload ?? {}),
				(sent) => sent.status === 201,
				(issue) => planIssues.add(issue.id.toLowerCase()),
				(issue) => issue.identifier,
			),

		createComment: (input) =>
			run(
				"create_comment",
				input?.kind === "note" ? "note_comment" : "comment_create",
				() => {
					const issueId = requirePlanIssue(input.issueId);
					const content = body(input.content);
					let full: string;
					const logFields: Record<string, MulticaActionScalar | undefined> = { content: null };
					if (input.kind === "note") {
						full = NOTE_PREFIX.test(content) ? content : `/note ${content}`;
					} else if (NOTE_PREFIX.test(content)) {
						refuse("use a note comment");
					} else if (input.kind === "plain") {
						full = content;
					} else if (input.kind === "mention") {
						const target = input.target;
						if (target?.type !== "agent" && target?.type !== "squad") refuse("invalid mention target");
						const id = uuid(target.id);
						if (!confirmedTargets.has(targetKey({ type: target.type, id }))) refuse("mention target is not a confirmed plan target");
						const label = text(target.label, MAX_LABEL);
						if (/[[\]()\n\r]/.test(label)) refuse("invalid mention label");
						full = `[@${label}](mention://${target.type}/${id}) ${content}`;
						logFields.mention_type = target.type;
						logFields.mention_id = id;
					} else {
						refuse("invalid comment kind");
					}
					let idempotencyKey: string | undefined;
					if (input.idempotencyKey !== undefined) {
						if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length > MAX_IDEMPOTENCY_KEY || !IDEMPOTENCY_KEY.test(input.idempotencyKey)) refuse("invalid idempotency key");
						idempotencyKey = input.idempotencyKey;
					}
					return { kind: "create_comment", logKind: input.kind === "note" ? "note_comment" : "comment_create", path: `/api/issues/${issueId}/comments`, payload: { content: full }, issueId, idempotencyKey, logFields };
				},
				(sent, prepared) => projectComment(sent.json, sent.replayed, prepared.issueId ?? ""),
				(sent) => sent.status === 201 || (sent.status === 200 && sent.replayed),
			),

		cancelTask: (input) =>
			run(
				"cancel_task",
				"task_cancel",
				() => {
					const issueId = requirePlanIssue(input.issueId);
					const taskId = uuid(input.taskId);
					return { kind: "cancel_task", logKind: "task_cancel", path: `/api/issues/${issueId}/tasks/${taskId}/cancel`, payload: null, issueId, logFields: { task_id: taskId } };
				},
				(sent, prepared) => projectTask(sent.json, prepared.issueId ?? "", String(prepared.logFields.task_id)),
				(sent) => sent.status === 200,
			),
	};
}
