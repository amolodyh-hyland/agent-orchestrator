import { randomUUID } from "node:crypto";
import { MULTICA_ACTIVE_TASK_STATUSES, type AwarenessIssue, type AwarenessRun } from "../shared/multica-awareness";
import type { MainProcessDelegationAuthority } from "./multica-delegation-authority";
import type { DelegationIntent, DelegationJournal, DelegationRecord, MainProcessDelegationActions, MulticaDelegationCoordinator } from "./multica-delegation-coordinator";
import type { PublicApiBinding } from "./multica-public-api";
import type { MulticaPlanTarget, MulticaWriteClient, MulticaWriteFailure } from "./multica-write-client";
import type { RolePlanJournal, RolePlanResultJournal } from "./multica-role-plan-journal";
import type { RolePlanResultStep } from "./multica-role-plan-reads";
import { rolePlanStepBrief, rolePlanStepResult, type RolePlanResultRead } from "./multica-role-plan-results";
import {
	MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS, amendedRolePlan, rolePlanActive, rolePlanIntentHash, rolePlanIntentProblem, rolePlanPendingStep, rolePlanStepEnded, rolePlanStepReplaced,
	type RolePlanApproval, type RolePlanIntent, type RolePlanPauseReason, type RolePlanRecord, type RolePlanStepIntent,
} from "./multica-role-plan";

export type RolePlanDraft = { projectId: string; sessionId: string; intent: RolePlanIntent };
/** A Multica issue with the creator and creation time from its issue response. */
export type RolePlanObservedIssue = AwarenessIssue & { creatorType: string; creatorId: string; createdAt: string };
/** What Multica shows for a plan issue now. `issue` is null when the issue no longer exists. */
export type RolePlanIssueObservation = { issue: RolePlanObservedIssue | null; runs: readonly AwarenessRun[] };
/** A changed plan: `basedOn` is the intent hash the change was drafted against. */
export type RolePlanChange = { basedOn: string; intent: RolePlanIntent; replaces: Readonly<Record<string, string>> };
export type RolePlanWriteAccess = { actor: "user_confirmed"; confirmedTargets: MulticaPlanTarget[]; planIssueIds: string[] };

export type RolePlanRunnerOptions = {
	journal: RolePlanJournal;
	confirmations: Pick<MainProcessDelegationAuthority, "rolePlanConfirmationProof" | "rolePlanAmendmentProof">;
	/** The role runs setting. Stop still works when it is off. */
	enabled: () => boolean;
	/** A write client for the plan's connection, or null when it or its consented credential is missing. */
	writeClient: (binding: PublicApiBinding, access: RolePlanWriteAccess) => MulticaWriteClient | null;
	/** Null while the issue cannot be read. */
	observeIssue: (binding: PublicApiBinding, issueId: string) => Promise<RolePlanIssueObservation | null>;
	/** The sub-issues of a parent (GET /api/issues/{id}/children); null while they cannot be read. */
	listChildren: (binding: PublicApiBinding, parentIssueId: string) => Promise<RolePlanObservedIssue[] | null>;
	/** The Multica user the consented credential writes as; null while it is unknown. */
	actingMember: (binding: PublicApiBinding) => Promise<string | null>;
	/** Whether each step's role still maps to the confirmed target; null while that cannot be checked. */
	targetsCurrent: (projectId: string, intent: RolePlanIntent, steps: readonly RolePlanStepIntent[]) => Promise<boolean | null>;
	/**
	 * Ended issue steps' results. When set, a done step is marked succeeded only after its final comment and pull
	 * requests were read and imported as untrusted text, and each later step's brief carries the handoff block.
	 */
	results?: {
		journal: RolePlanResultJournal;
		/** Null while the result cannot be read. */
		read: (binding: PublicApiBinding, issueId: string, step: RolePlanResultStep) => Promise<RolePlanResultRead | null>;
	};
	delegations: { human: MainProcessDelegationActions; coordinator: Pick<MulticaDelegationCoordinator, "process">; journal: Pick<DelegationJournal, "find"> };
	/** Links a hand-over parent to the session as an observer; false or a throw is retried on later passes, a bounded number of times. */
	onHandoverParent?: (plan: RolePlanRecord) => Promise<boolean> | boolean;
	now?: () => Date;
};

export type MulticaRolePlanRunner = {
	human: {
		/** The single user confirmation for a whole plan: its steps, targets and limits. */
		confirmFromUserAction(draft: RolePlanDraft, approved: RolePlanApproval): Promise<RolePlanRecord>;
		stopFromUserAction(planId: string, approved: RolePlanApproval): Promise<RolePlanRecord>;
		/** A diff confirmation: the changed plan replaces the confirmed one only through this. */
		amendFromUserAction(planId: string, change: RolePlanChange, approved: RolePlanApproval): Promise<RolePlanRecord>;
		/** Continues a paused plan whose pause no longer applies; anything that changed needs a diff confirmation instead. */
		resumeFromUserAction(planId: string, approved: RolePlanApproval): Promise<RolePlanRecord>;
		/** Ends a step Stop could not resolve, after the user dealt with it in Multica. */
		resolveFromUserAction(planId: string, stepId: string, approved: RolePlanApproval): Promise<RolePlanRecord>;
		/** Posts the user's comment, mentioning the Chief of Staff, on a running or paused hand-over's issue. */
		steerFromUserAction(planId: string, steer: { id: string; text: string }, approved: RolePlanApproval): Promise<RolePlanRecord>;
	};
	advance(planId: string): Promise<RolePlanRecord>;
	/** Continues every unfinished plan, for example after a restart. */
	resumeAll(): Promise<RolePlanRecord[]>;
};

/** Outcomes after which the issue may or may not exist, or that a later attempt may clear. */
const RETRYABLE_CREATE: readonly MulticaWriteFailure["kind"][] = ["timeout", "unreachable", "server_error", "bad_response", "rate_limited", "no_credential", "unauthorized", "conflict"];
const MAX_EDITS = 50;
const RETRY_REQUESTED = "retry_requested";
const STOP_UNRESOLVED = "stop_unresolved";
const RESOLVED_BY_USER = "resolved_by_user";
const TRANSIENT_DELEGATION_ERRORS = ["journal_unavailable", "journal_conflict", "connection_changed", "invalid_journal_origin"];

function approval(value: RolePlanApproval): RolePlanApproval {
	if (!value?.id?.trim() || !value.userId?.trim() || !Number.isFinite(Date.parse(value.at))) throw new Error("confirmation_required");
	const normalized = { id: value.id, userId: value.userId, at: value.at };
	if (Object.keys(value).length !== 3) throw new Error("confirmation_required");
	return normalized;
}

function verify(plan: RolePlanRecord): RolePlanRecord {
	approval({ id: plan.confirmationId, userId: plan.confirmedBy, at: plan.confirmedAt });
	if (rolePlanIntentHash(plan.intent) !== plan.intentHash || rolePlanIntentProblem(plan.intent) !== null || plan.steps.length !== plan.intent.steps.length) throw new Error("plan_hash_mismatch");
	return plan;
}

const message = (error: unknown) => (error instanceof Error ? error.message : "");
/** A hand-over plan has one step: the parent issue itself, assigned to the Chief of Staff. */
export const isRolePlanHandover = (plan: Pick<RolePlanRecord, "intent">) => plan.intent.steps[0]?.kind === "handover";

export function createMulticaRolePlanRunner(options: RolePlanRunnerOptions): MulticaRolePlanRunner {
	const { journal } = options;
	const now = () => (options.now?.() ?? new Date()).toISOString();
	const queues = new Map<string, Promise<unknown>>();
	// Observer link attempts per plan in this process; the link store ignores a link it already has.
	const observerLinks = new Map<string, { linked: boolean; attempts: number }>();
	function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const next = (queues.get(id) ?? Promise.resolve()).catch(() => undefined).then(fn);
		queues.set(id, next);
		void next.finally(() => { if (queues.get(id) === next) queues.delete(id); }).catch(() => undefined);
		return next;
	}
	async function load(planId: string): Promise<RolePlanRecord> {
		const plan = await journal.get(planId);
		if (!plan) throw new Error("plan_not_found");
		return verify(plan);
	}
	function update(plan: RolePlanRecord, change: (next: RolePlanRecord) => void): Promise<RolePlanRecord> {
		const next = structuredClone(plan);
		change(next);
		return journal.save(next);
	}
	const pause = (next: RolePlanRecord, reason: Exclude<RolePlanPauseReason, "">) => {
		if (next.state === "running") { next.state = "paused"; next.pauseReason = reason; }
	};
	// The assignees and mention targets come only from the confirmed plan the daemon accepted with its proof.
	function client(plan: RolePlanRecord): MulticaWriteClient {
		const confirmedTargets = plan.intent.steps.filter((s) => s.kind !== "delegation").map((s) => ({ type: s.targetType, id: s.targetId }));
		const planIssueIds = [plan.parent.issueId, ...plan.steps.map((s) => s.issueId)].filter((id) => id !== "");
		const result = options.writeClient(plan.intent.binding, { actor: "user_confirmed", confirmedTargets, planIssueIds });
		if (!result) throw new Error("connection_unavailable");
		return result;
	}
	const intentOf = (plan: RolePlanRecord, n: number) => plan.intent.steps[n];
	// The confirmed brief plus the handoff block; imported results never change, so every attempt sends the same text.
	async function briefOf(plan: RolePlanRecord, n: number): Promise<string> {
		return options.results ? rolePlanStepBrief(plan, n, await options.results.journal.listResults(plan.planId)) : intentOf(plan, n).brief;
	}
	// The plan confirmation covers the import; it is read only while role runs are on. False keeps the step running.
	async function importResult(plan: RolePlanRecord, n: number): Promise<boolean> {
		if (!options.results) return true;
		if (!options.enabled()) return false;
		const step = plan.steps[n];
		const s = intentOf(plan, n);
		const read = await options.results.read(plan.intent.binding, step.issueId, { targetType: s.targetType, targetId: s.targetId, since: step.firstAttemptAt });
		if (!read) return false;
		try {
			await options.results.journal.importResult(rolePlanStepResult(plan, step.id, read, now()));
			return true;
		} catch {
			return false;
		}
	}

	function recordFailure(next: RolePlanRecord): boolean {
		next.failures.push(now());
		const { breakerFailures, breakerWindowMinutes } = next.intent.limits;
		const since = Date.parse(now()) - breakerWindowMinutes * 60_000;
		return next.failures.filter((at) => Date.parse(at) > since).length >= breakerFailures;
	}
	function edit(next: RolePlanRecord, stepId: string, field: "assignee" | "status" | "deleted", value: string) {
		const last = [...next.edits].reverse().find((e) => e.stepId === stepId && e.field === field);
		if (last?.value !== value && next.edits.length < MAX_EDITS) next.edits.push({ stepId, field, value, at: now() });
	}

	type Expected = { title: string; parentIssueId: string | null; assignee: { type: string; id: string } | null; firstAttemptAt: string };
	const handoverAssignee = (plan: RolePlanRecord) => (isRolePlanHandover(plan) ? { type: plan.intent.steps[0].targetType, id: plan.intent.steps[0].targetId } : null);
	const parentExpected = (plan: RolePlanRecord): Expected => ({ title: plan.intent.title, parentIssueId: null, assignee: handoverAssignee(plan), firstAttemptAt: plan.parent.firstAttemptAt });
	function stepExpected(plan: RolePlanRecord, n: number): Expected {
		const s = intentOf(plan, n);
		return { title: s.title, parentIssueId: plan.parent.issueId, assignee: { type: s.targetType, id: s.targetId }, firstAttemptAt: plan.steps[n].firstAttemptAt };
	}
	// Multica reports timestamps to the second, so the first attempt is compared at that precision.
	const createdSince = (createdAt: string, firstAttemptAt: string) =>
		Number.isFinite(Date.parse(createdAt)) && Number.isFinite(Date.parse(firstAttemptAt)) && Date.parse(createdAt) >= Math.floor(Date.parse(firstAttemptAt) / 1000) * 1000;
	// Multica's duplicate rule ignores the creator, so an issue counts as this plan's only if the
	// consented user created it after the first attempt, in the confirmed place, for the confirmed target.
	function made(issue: RolePlanObservedIssue, member: string, expected: Expected): boolean {
		return issue.creatorType === "member" && issue.creatorId === member && createdSince(issue.createdAt, expected.firstAttemptAt);
	}
	function ours(plan: RolePlanRecord, issue: RolePlanObservedIssue, member: string, expected: Expected): boolean {
		return made(issue, member, expected) && issue.workspaceId === plan.intent.binding.workspaceId && issue.title === expected.title &&
			issue.parentIssueId === expected.parentIssueId && issue.projectId === (plan.intent.multicaProjectId || null) &&
			(issue.assigneeType ?? null) === (expected.assignee?.type ?? null) && (issue.assigneeId ?? null) === (expected.assignee?.id ?? null);
	}

	// After an ambiguous create, Multica's active-duplicate 409 names the issue an earlier attempt made.
	async function adoptable(plan: RolePlanRecord, issueId: string | undefined, expected: Expected): Promise<RolePlanObservedIssue | null> {
		if (!issueId) return null;
		const [seen, member] = await Promise.all([options.observeIssue(plan.intent.binding, issueId), options.actingMember(plan.intent.binding)]);
		const issue = seen?.issue;
		if (!issue || !member || issue.id !== issueId || !ours(plan, issue, member, expected)) return null;
		return issue;
	}

	async function createParent(plan: RolePlanRecord): Promise<RolePlanRecord> {
		if (plan.parent.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return update(plan, failParent);
		const retry = plan.parent.state === "creating";
		plan = await update(plan, (next) => { next.parent = { ...next.parent, state: "creating", attempts: next.parent.attempts + 1, firstAttemptAt: next.parent.firstAttemptAt || now() }; });
		const { intent } = plan;
		const assignee = handoverAssignee(plan);
		// A hand-over's parent is its only step: it carries the brief and is assigned to the Chief of Staff.
		const result = await client(plan).createIssue({
			title: intent.title, description: assignee ? intent.steps[0].brief : intent.description,
			...(assignee ? { assignee } : {}), ...(intent.multicaProjectId ? { projectId: intent.multicaProjectId } : {}),
		});
		const created = result.ok ? { id: result.data.id, identifier: result.data.identifier }
			: retry && result.kind === "duplicate" ? await adoptable(plan, result.duplicateIssueId, parentExpected(plan)) : null;
		if (created) return update(plan, (next) => {
			next.parent = { ...next.parent, state: "created", issueId: created.id, identifier: created.identifier };
			if (assignee) next.steps[0] = { ...next.steps[0], state: "running", issueId: created.id, identifier: created.identifier, attempts: next.parent.attempts, firstAttemptAt: next.parent.firstAttemptAt };
		});
		if (!result.ok && RETRYABLE_CREATE.includes(result.kind)) return plan;
		return update(plan, failParent);
	}

	// Create failures count toward the breaker like failed runs.
	function failParent(next: RolePlanRecord) {
		pause(next, recordFailure(next) ? "breaker" : "parent_failed");
	}
	function failStep(next: RolePlanRecord, n: number, code: string, reason: Exclude<RolePlanPauseReason, ""> = "step_failed") {
		next.steps[n] = { ...next.steps[n], state: "failed", failureCode: code.slice(0, 64) };
		pause(next, reason);
	}
	function failCreate(next: RolePlanRecord, n: number, code: string) {
		failStep(next, n, code, recordFailure(next) ? "breaker" : "step_failed");
	}
	const startAttempt = (step: RolePlanRecord["steps"][number]) => ({ ...step, state: "creating" as const, attempts: step.attempts + 1, firstAttemptAt: step.firstAttemptAt || now() });

	async function createStepIssue(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		if (step.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return update(plan, (next) => failCreate(next, n, "create_unknown"));
		const retry = step.state === "creating";
		const description = await briefOf(plan, n);
		plan = await update(plan, (next) => { next.steps[n] = startAttempt(step); });
		const s = intentOf(plan, n);
		const result = await client(plan).createIssue({
			title: s.title, description, assignee: { type: s.targetType, id: s.targetId },
			parentIssueId: plan.parent.issueId, stage: s.stage, ...(plan.intent.multicaProjectId ? { projectId: plan.intent.multicaProjectId } : {}),
		});
		const created = result.ok ? { id: result.data.id, identifier: result.data.identifier }
			: retry && result.kind === "duplicate" ? await adoptable(plan, result.duplicateIssueId, stepExpected(plan, n)) : null;
		if (created) return update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "running", issueId: created.id, identifier: created.identifier }; });
		if (!result.ok && RETRYABLE_CREATE.includes(result.kind)) return plan;
		return update(plan, (next) => failCreate(next, n, result.ok ? "duplicate" : result.kind));
	}

	function delegationIntent(plan: RolePlanRecord, n: number, instructions = intentOf(plan, n).brief): DelegationIntent {
		const s = intentOf(plan, n);
		const { serverKey, origin, workspaceId } = plan.intent.binding;
		return {
			binding: { serverKey, origin, workspaceId },
			payload: { agent_id: s.targetId, expected_runtime_id: s.runtimeId, source: { system: "ao", project_id: plan.projectId, task_id: `role-plan:${plan.planId}:${s.id}` }, task: { title: s.title, instructions } },
		};
	}
	// Each delegation step is confirmed by the plan confirmation; its approval id is derived from it so a replay reuses the same request.
	const delegationApproval = (plan: RolePlanRecord, n: number, retry: number) => ({
		id: `${plan.confirmationId}/${plan.steps[n].id}${retry ? `/retry-${retry}` : ""}`, userId: plan.confirmedBy, at: plan.confirmedAt,
	});

	async function startDelegation(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		if (step.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return update(plan, (next) => failCreate(next, n, "delegation_unavailable"));
		const instructions = await briefOf(plan, n);
		plan = await update(plan, (next) => { next.steps[n] = startAttempt(step); });
		let record: DelegationRecord;
		try {
			record = await options.delegations.human.confirmFromUserAction(delegationIntent(plan, n, instructions), delegationApproval(plan, n, 0));
		} catch (error) {
			if (TRANSIENT_DELEGATION_ERRORS.includes(message(error))) return plan;
			return update(plan, (next) => failCreate(next, n, message(error) || "delegation_refused"));
		}
		return update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "running", delegationRequestId: record.requestId }; });
	}

	async function stepFailed(plan: RolePlanRecord, n: number, runId: string, code: string): Promise<RolePlanRecord> {
		return update(plan, (next) => {
			const step = next.steps[n];
			const tripped = recordFailure(next);
			if (next.state === "running" && !tripped && step.retries < next.intent.limits.freeRetries) {
				next.steps[n] = { ...step, retries: step.retries + 1, lastRunId: runId, failureCode: RETRY_REQUESTED };
			} else {
				next.steps[n] = { ...step, lastRunId: runId };
				failStep(next, n, code, tripped ? "breaker" : "step_failed");
			}
		});
	}

	// A free retry re-runs the step with the same target and brief and needs no new confirmation.
	async function sendRetry(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		const s = intentOf(plan, n);
		if (s.kind !== "delegation") {
			const result = await client(plan).createComment({
				kind: "mention", issueId: step.issueId, target: { type: s.targetType, id: s.targetId, label: s.targetLabel },
				content: "Please try this step again.", idempotencyKey: `role-plan-${plan.planId}-${step.id}-retry-${step.retries}`,
			});
			if (!result.ok && RETRYABLE_CREATE.includes(result.kind)) return plan;
			return update(plan, (next) => { if (result.ok) next.steps[n].failureCode = ""; else failStep(next, n, `retry_${result.kind}`); });
		}
		const instructions = await briefOf(plan, n);
		let record: DelegationRecord;
		try {
			record = await options.delegations.human.confirmFromUserAction(delegationIntent(plan, n, instructions), delegationApproval(plan, n, step.retries), step.delegationRequestId);
		} catch (error) {
			if (TRANSIENT_DELEGATION_ERRORS.includes(message(error))) return plan;
			return update(plan, (next) => failStep(next, n, message(error) || "delegation_refused"));
		}
		return update(plan, (next) => { next.steps[n] = { ...next.steps[n], delegationRequestId: record.requestId, failureCode: "" }; });
	}

	async function observeIssueStep(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		const s = intentOf(plan, n);
		const seen = await options.observeIssue(plan.intent.binding, step.issueId);
		if (!seen) return plan;
		const issue = seen.issue;
		if (!issue) return update(plan, (next) => { edit(next, step.id, "deleted", "true"); next.steps[n] = { ...step, state: "cancelled", failureCode: "issue_deleted" }; pause(next, "step_cancelled"); });
		const assignee = `${issue.assigneeType ?? "none"}:${issue.assigneeId ?? ""}`;
		const assigned = issue.assigneeType === s.targetType && issue.assigneeId === s.targetId;
		const editedAway = !assigned && plan.edits.every((e) => !(e.stepId === step.id && e.field === "assignee" && e.value === assignee));
		const done = issue.statusCategory === "done" || issue.status === "done";
		const cancelled = issue.statusCategory === "cancelled" || issue.status === "cancelled";
		const runs = seen.runs.filter((r) => r.issueId === step.issueId);
		const running = runs.some((r) => MULTICA_ACTIVE_TASK_STATUSES.includes(r.status) || r.retryPending || r.outcomeUnknown);
		if (done || cancelled || editedAway) {
			// Multica posts an agent's final output when its run ends, so a step done mid-run is read once the run is over.
			if (done && (running || !(await importResult(plan, n)))) return plan;
			plan = await update(plan, (next) => {
				// A teammate's change is recorded and respected, never reverted.
				if (!assigned) edit(next, step.id, "assignee", assignee);
				if (done) next.steps[n] = { ...next.steps[n], state: "succeeded", failureCode: "" };
				else if (cancelled) { edit(next, step.id, "status", issue.status); next.steps[n] = { ...next.steps[n], state: "cancelled" }; pause(next, "step_cancelled"); }
			});
			if (done || cancelled) return plan;
		}
		if (!assigned) return plan;
		if (step.failureCode === RETRY_REQUESTED) return retryOrFail(plan, n);
		if (running) return plan;
		const latest = [...runs].sort((a, b) => (a.endedAt ?? a.startedAt ?? "").localeCompare(b.endedAt ?? b.startedAt ?? "")).at(-1);
		if (!latest || latest.status !== "failed" || latest.id === step.lastRunId) return plan;
		plan = await stepFailed(plan, n, latest.id, latest.failureReason ?? "run_failed");
		return plan.steps[n].failureCode === RETRY_REQUESTED ? retryOrFail(plan, n) : plan;
	}

	// The free retry is sent only while role runs are on; until then it stays requested.
	function retryOrFail(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		if (plan.state !== "running") return update(plan, (next) => failStep(next, n, "run_failed"));
		return options.enabled() ? sendRetry(plan, n) : Promise.resolve(plan);
	}

	async function observeDelegationStep(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		if (step.failureCode === RETRY_REQUESTED) return retryOrFail(plan, n);
		let record: DelegationRecord;
		try {
			record = await options.delegations.coordinator.process(step.delegationRequestId, () => plan.state === "running");
		} catch {
			return plan;
		}
		const status = record.remote?.status;
		if (record.state === "terminal" && status === "completed") return update(plan, (next) => { next.steps[n] = { ...step, state: "succeeded", failureCode: "" }; });
		if (record.state === "terminal" && status === "cancelled") return update(plan, (next) => { next.steps[n] = { ...step, state: "cancelled" }; pause(next, "step_cancelled"); });
		if (record.state !== "terminal" && record.state !== "rejected") return plan;
		plan = await stepFailed(plan, n, record.requestId, record.remote?.failure_reason ?? record.failureCode ?? "run_failed");
		return plan.steps[n].failureCode === RETRY_REQUESTED ? retryOrFail(plan, n) : plan;
	}

	// A step a diff confirmation replaced no longer holds its stage; its replacement does.
	function openStage(plan: RolePlanRecord): number | undefined {
		const open = plan.intent.steps.filter((_, n) => plan.steps[n].state !== "succeeded" && !rolePlanStepReplaced(plan.steps[n])).map((s) => s.stage);
		return open.length ? Math.min(...open) : undefined;
	}
	const stageMembers = (plan: RolePlanRecord, stage: number) =>
		plan.intent.steps.map((s, n) => ({ s, n })).filter(({ s, n }) => s.stage === stage && !rolePlanStepReplaced(plan.steps[n]));
	const blocked = (plan: RolePlanRecord, stage: number) =>
		stageMembers(plan, stage).some(({ n }) => plan.steps[n].state === "failed" || plan.steps[n].state === "cancelled");

	async function startSteps(plan: RolePlanRecord): Promise<RolePlanRecord> {
		const stage = openStage(plan);
		if (stage === undefined) return update(plan, (next) => { next.state = "completed"; });
		const members = stageMembers(plan, stage);
		if (blocked(plan, stage)) return update(plan, (next) => pause(next, "step_failed"));
		if (members.every(({ n }) => plan.steps[n].state === "pending")) {
			// Role targets are checked again before each stage opens.
			const current = await options.targetsCurrent(plan.projectId, plan.intent, members.map(({ s }) => s));
			if (current === null) return plan;
			if (!current) return update(plan, (next) => pause(next, "target_changed"));
		}
		for (const { s, n } of members) {
			// A hand-over step starts with its parent issue.
			if (plan.state !== "running" || plan.steps[n].state !== "pending" || s.kind === "handover") continue;
			if (plan.steps.filter((x) => x.state === "creating" || x.state === "running").length >= plan.intent.limits.maxConcurrentRuns) break;
			plan = s.kind === "issue" ? await createStepIssue(plan, n) : await startDelegation(plan, n);
		}
		return plan;
	}

	// A failing observer link never holds the plan back.
	async function linkObserver(plan: RolePlanRecord): Promise<void> {
		const link = observerLinks.get(plan.planId) ?? { linked: false, attempts: 0 };
		if (!options.onHandoverParent || link.linked || link.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return;
		link.attempts++;
		observerLinks.set(plan.planId, link);
		link.linked = await Promise.resolve(options.onHandoverParent(structuredClone(plan))).catch(() => false) === true;
	}

	async function pass(planId: string): Promise<RolePlanRecord> {
		let plan = await load(planId);
		if (plan.state === "stopping") return stopPass(plan);
		if (!rolePlanActive(plan)) return plan;
		const running = () => plan.state === "running" && options.enabled();
		if (plan.parent.state !== "created") {
			if (!running()) return plan;
			plan = await createParent(plan);
			if (plan.parent.state !== "created") return plan;
		}
		if (isRolePlanHandover(plan)) await linkObserver(plan);
		for (let n = 0; n < plan.steps.length; n++) {
			const step = plan.steps[n];
			if (step.state === "creating") {
				if (!running()) continue;
				plan = intentOf(plan, n).kind === "issue" ? await createStepIssue(plan, n) : await startDelegation(plan, n);
			} else if (step.state === "running") {
				plan = intentOf(plan, n).kind !== "delegation" ? await observeIssueStep(plan, n) : await observeDelegationStep(plan, n);
			}
		}
		return running() ? startSteps(plan) : plan;
	}

	// Stop cancels only runs on issues this plan created, and only through the plan's write client.
	async function cancelRuns(plan: RolePlanRecord, issueId: string): Promise<boolean> {
		const seen = await options.observeIssue(plan.intent.binding, issueId);
		if (!seen) return false;
		let cancelled = true;
		for (const run of seen.runs) {
			if (run.issueId !== issueId || !MULTICA_ACTIVE_TASK_STATUSES.includes(run.status)) continue;
			const result = await client(plan).cancelTask({ issueId, taskId: run.id });
			if (!result.ok && result.kind !== "not_found" && result.kind !== "conflict") cancelled = false;
		}
		return cancelled;
	}

	// A create whose outcome is unknown is looked up among the parent's sub-issues: the issue is
	// recorded so its runs can be cancelled, or the step had no issue. Null while it cannot be told.
	async function findStepIssue(plan: RolePlanRecord, n: number): Promise<RolePlanObservedIssue | "absent" | null> {
		const expected = stepExpected(plan, n);
		const [children, member] = await Promise.all([options.listChildren(plan.intent.binding, plan.parent.issueId), options.actingMember(plan.intent.binding)]);
		if (!children || !member) return null;
		// The creation time never proves absence: Multica's clock may differ from this one, so a
		// same-title sub-issue by the consented member that fails only the time bound stays unresolved.
		const candidates = children.filter((c) => c.parentIssueId === plan.parent.issueId && c.title === expected.title && c.creatorType === "member" && c.creatorId === member);
		if (candidates.length === 0) return "absent";
		return candidates.length === 1 && ours(plan, candidates[0], member, expected) ? candidates[0] : null;
	}

	async function stopIssueStep(plan: RolePlanRecord, n: number): Promise<[RolePlanRecord, boolean]> {
		if (plan.steps[n].state === "pending") return [plan, true];
		if (!plan.steps[n].issueId) {
			const found = await findStepIssue(plan, n);
			if (found === "absent") return [plan, true];
			if (!found) return [plan, false];
			plan = await update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "running", issueId: found.id, identifier: found.identifier }; });
		}
		return [plan, await cancelRuns(plan, plan.steps[n].issueId)];
	}

	// The step's current delegation is looked up by its task id, which also finds a rerun or a create
	// that was journaled before its outcome was saved here. It ends only once Multica confirms it.
	async function stopDelegationStep(plan: RolePlanRecord, n: number, stop: RolePlanApproval): Promise<boolean> {
		const step = plan.steps[n];
		if (step.state === "pending") return true;
		const current = await options.delegations.journal.find(plan.projectId, delegationIntent(plan, n).payload.source.task_id);
		const requestId = current?.requestId ?? step.delegationRequestId;
		if (!requestId) return true;
		const record = await options.delegations.human.cancelFromUserAction(requestId, stop);
		return record.remote?.terminal === true || record.state === "rejected";
	}

	async function stopPass(plan: RolePlanRecord): Promise<RolePlanRecord> {
		const stop = plan.stop;
		if (!stop) throw new Error("confirmation_required");
		// A role plan's parent has no assignee, so an unknown parent create starts no run.
		const parentStopped = plan.parent.issueId ? await cancelRuns(plan, plan.parent.issueId).catch(() => false) : true;
		for (let n = 0; n < plan.steps.length; n++) {
			if (rolePlanStepEnded(plan.steps[n].state)) continue;
			let ended = false;
			const kind = intentOf(plan, n).kind;
			if (kind === "handover") {
				// A hand-over parent of unknown outcome may exist and run, so the user resolves it in Multica.
				// Issues the Chief of Staff created stay theirs.
				ended = plan.parent.issueId ? parentStopped : plan.parent.state !== "creating";
			} else if (kind === "issue") {
				const result = await stopIssueStep(plan, n).catch(() => null);
				if (result) [plan, ended] = result;
			} else {
				ended = await stopDelegationStep(plan, n, stop).catch(() => false);
			}
			if (ended) plan = await update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "cancelled" }; });
			else if (plan.steps[n].failureCode !== STOP_UNRESOLVED) plan = await update(plan, (next) => { next.steps[n].failureCode = STOP_UNRESOLVED; });
		}
		// Until every run is cancelled or proven absent the plan stays stopping, and the next pass retries.
		if (parentStopped && plan.steps.every((s) => rolePlanStepEnded(s.state))) plan = await update(plan, (next) => { next.state = "stopped"; });
		return plan;
	}

	const runner: MulticaRolePlanRunner = {
		human: {
			async confirmFromUserAction(draft, approved) {
				if (!options.enabled()) throw new Error("role_runs_disabled");
				const by = approval(approved);
				const { serverKey, origin, workspaceId } = draft.intent.binding;
				const intent: RolePlanIntent = structuredClone({ ...draft.intent, binding: { serverKey, origin, workspaceId } });
				const problem = rolePlanIntentProblem(intent);
				if (problem) throw new Error(problem);
				if ((await options.targetsCurrent(draft.projectId, intent, intent.steps)) !== true) throw new Error("target_changed");
				const record: RolePlanRecord = {
					planId: randomUUID(), projectId: draft.projectId, sessionId: draft.sessionId,
					confirmationId: by.id, confirmedBy: by.userId, confirmedAt: by.at,
					intent, intentHash: rolePlanIntentHash(intent), version: 0, state: "running", pauseReason: "",
					parent: { state: "pending", issueId: "", identifier: "", attempts: 0, firstAttemptAt: "" },
					steps: intent.steps.map((s) => rolePlanPendingStep(s.id)),
					failures: [], edits: [], stop: null, amendments: [],
				};
				return verify(await journal.reserve(record, options.confirmations.rolePlanConfirmationProof(record)));
			},
			stopFromUserAction: (planId, approved) => serial(planId, async () => {
				const by = approval(approved);
				let plan = await load(planId);
				if (!rolePlanActive(plan)) return plan;
				if (plan.state !== "stopping") plan = await update(plan, (next) => { next.state = "stopping"; next.pauseReason = ""; next.stop = by; });
				return stopPass(plan);
			}),
			amendFromUserAction: (planId, change, approved) => serial(planId, async () => {
				if (!options.enabled()) throw new Error("role_runs_disabled");
				const by = approval(approved);
				const plan = await load(planId);
				if (plan.intentHash !== change.basedOn) throw new Error("plan_changed");
				const next = amendedRolePlan(plan, change.intent, change.replaces, by);
				// Every step that has not started is checked against the role map it would run with.
				const waiting = next.intent.steps.filter((_, n) => next.steps[n].state === "pending");
				if (waiting.length && (await options.targetsCurrent(next.projectId, next.intent, waiting)) !== true) throw new Error("target_changed");
				return verify(await journal.amend(next, options.confirmations.rolePlanAmendmentProof(next)));
			}),
			resumeFromUserAction: (planId, approved) => serial(planId, async () => {
				if (!options.enabled()) throw new Error("role_runs_disabled");
				approval(approved);
				let plan = await load(planId);
				if (plan.state !== "paused") throw new Error("plan_not_paused");
				if (plan.pauseReason === "parent_failed") throw new Error("parent_failed");
				const stage = openStage(plan);
				if (stage !== undefined) {
					if (blocked(plan, stage)) throw new Error("step_failed");
					const members = stageMembers(plan, stage);
					if (members.every(({ n }) => plan.steps[n].state === "pending") && (await options.targetsCurrent(plan.projectId, plan.intent, members.map(({ s }) => s))) !== true) throw new Error("target_changed");
				}
				plan = await update(plan, (next) => { next.state = "running"; next.pauseReason = ""; });
				return pass(planId);
			}),
			resolveFromUserAction: (planId, stepId, approved) => serial(planId, async () => {
				approval(approved);
				let plan = await load(planId);
				const n = plan.steps.findIndex((step) => step.id === stepId);
				if (plan.state !== "stopping" || n < 0 || rolePlanStepEnded(plan.steps[n].state) || plan.steps[n].failureCode !== STOP_UNRESOLVED) throw new Error("step_not_unresolved");
				plan = await update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "cancelled", failureCode: RESOLVED_BY_USER }; });
				return stopPass(plan);
			}),
			steerFromUserAction: (planId, steer, approved) => serial(planId, async () => {
				if (!options.enabled()) throw new Error("role_runs_disabled");
				approval(approved);
				const plan = await load(planId);
				const step = plan.steps[0];
				if (!isRolePlanHandover(plan) || (plan.state !== "running" && plan.state !== "paused") || step.state !== "running" || !plan.parent.issueId) throw new Error("plan_not_steerable");
				const s = intentOf(plan, 0);
				const result = await client(plan).createComment({
					kind: "mention", issueId: plan.parent.issueId, target: { type: s.targetType, id: s.targetId, label: s.targetLabel },
					content: steer.text, idempotencyKey: `role-plan-${plan.planId}-steer-${steer.id}`,
				});
				if (!result.ok) throw new Error("steer_failed");
				return plan;
			}),
		},
		advance: (planId) => serial(planId, () => pass(planId)),
		async resumeAll() {
			const plans = await journal.listActive();
			const results = await Promise.allSettled(plans.map((plan) => runner.advance(plan.planId)));
			return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
		},
	};
	return runner;
}
