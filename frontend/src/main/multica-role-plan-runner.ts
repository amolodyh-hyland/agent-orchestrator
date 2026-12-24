import { randomUUID } from "node:crypto";
import { MULTICA_ACTIVE_TASK_STATUSES, type AwarenessIssue, type AwarenessRun } from "../shared/multica-awareness";
import type { MainProcessDelegationAuthority } from "./multica-delegation-authority";
import type { DelegationIntent, DelegationRecord, MainProcessDelegationActions, MulticaDelegationCoordinator } from "./multica-delegation-coordinator";
import type { PublicApiBinding } from "./multica-public-api";
import type { MulticaPlanTarget, MulticaWriteClient, MulticaWriteFailure } from "./multica-write-client";
import type { RolePlanJournal } from "./multica-role-plan-journal";
import {
	MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS, rolePlanActive, rolePlanIntentHash, rolePlanIntentProblem, rolePlanStepEnded,
	type RolePlanApproval, type RolePlanIntent, type RolePlanPauseReason, type RolePlanRecord, type RolePlanStepIntent,
} from "./multica-role-plan";

export type RolePlanDraft = { projectId: string; sessionId: string; intent: RolePlanIntent };
/** What Multica shows for a plan issue now. `issue` is null when the issue no longer exists. */
export type RolePlanIssueObservation = { issue: AwarenessIssue | null; runs: readonly AwarenessRun[] };
export type RolePlanWriteAccess = { actor: "user_confirmed"; confirmedTargets: MulticaPlanTarget[]; planIssueIds: string[] };

export type RolePlanRunnerOptions = {
	journal: RolePlanJournal;
	confirmations: Pick<MainProcessDelegationAuthority, "rolePlanConfirmationProof">;
	/** The role runs setting. Stop still works when it is off. */
	enabled: () => boolean;
	/** A write client for the plan's connection, or null when it or its consented credential is missing. */
	writeClient: (binding: PublicApiBinding, access: RolePlanWriteAccess) => MulticaWriteClient | null;
	/** Null while the issue cannot be read. */
	observeIssue: (binding: PublicApiBinding, issueId: string) => Promise<RolePlanIssueObservation | null>;
	/** Whether each step's role still maps to the confirmed target; null while that cannot be checked. */
	targetsCurrent: (intent: RolePlanIntent, steps: readonly RolePlanStepIntent[]) => Promise<boolean | null>;
	delegations: { human: MainProcessDelegationActions; coordinator: Pick<MulticaDelegationCoordinator, "process"> };
	now?: () => Date;
};

export type MulticaRolePlanRunner = {
	human: {
		/** The single user confirmation for a whole plan: its steps, targets and limits. */
		confirmFromUserAction(draft: RolePlanDraft, approved: RolePlanApproval): Promise<RolePlanRecord>;
		stopFromUserAction(planId: string, approved: RolePlanApproval): Promise<RolePlanRecord>;
	};
	advance(planId: string): Promise<RolePlanRecord>;
	/** Continues every unfinished plan, for example after a restart. */
	resumeAll(): Promise<RolePlanRecord[]>;
};

/** Outcomes after which the issue may or may not exist, or that a later attempt may clear. */
const RETRYABLE_CREATE: readonly MulticaWriteFailure["kind"][] = ["timeout", "unreachable", "server_error", "bad_response", "rate_limited", "no_credential", "unauthorized", "conflict"];
const MAX_EDITS = 50;
const RETRY_REQUESTED = "retry_requested";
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

export function createMulticaRolePlanRunner(options: RolePlanRunnerOptions): MulticaRolePlanRunner {
	const { journal } = options;
	const now = () => (options.now?.() ?? new Date()).toISOString();
	const queues = new Map<string, Promise<unknown>>();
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
		const confirmedTargets = plan.intent.steps.filter((s) => s.kind === "issue").map((s) => ({ type: s.targetType, id: s.targetId }));
		const planIssueIds = [plan.parent.issueId, ...plan.steps.map((s) => s.issueId)].filter((id) => id !== "");
		const result = options.writeClient(plan.intent.binding, { actor: "user_confirmed", confirmedTargets, planIssueIds });
		if (!result) throw new Error("connection_unavailable");
		return result;
	}
	const intentOf = (plan: RolePlanRecord, n: number) => plan.intent.steps[n];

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

	// After an ambiguous create, Multica's active-duplicate 409 names the issue an earlier attempt made.
	async function adoptable(plan: RolePlanRecord, issueId: string | undefined, title: string, parentIssueId: string | null): Promise<AwarenessIssue | null> {
		if (!issueId) return null;
		const seen = await options.observeIssue(plan.intent.binding, issueId);
		const issue = seen?.issue;
		if (!issue || issue.id !== issueId || issue.workspaceId !== plan.intent.binding.workspaceId || issue.title !== title || issue.parentIssueId !== parentIssueId || issue.projectId !== (plan.intent.multicaProjectId || null)) return null;
		return issue;
	}

	async function createParent(plan: RolePlanRecord): Promise<RolePlanRecord> {
		if (plan.parent.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return update(plan, (next) => pause(next, "parent_failed"));
		const retry = plan.parent.state === "creating";
		plan = await update(plan, (next) => { next.parent = { ...next.parent, state: "creating", attempts: next.parent.attempts + 1 }; });
		const { intent } = plan;
		const result = await client(plan).createIssue({ title: intent.title, description: intent.description, ...(intent.multicaProjectId ? { projectId: intent.multicaProjectId } : {}) });
		if (result.ok) return update(plan, (next) => { next.parent = { ...next.parent, state: "created", issueId: result.data.id, identifier: result.data.identifier }; });
		const adopted = retry && result.kind === "duplicate" ? await adoptable(plan, result.duplicateIssueId, intent.title, null) : null;
		if (adopted) return update(plan, (next) => { next.parent = { ...next.parent, state: "created", issueId: adopted.id, identifier: adopted.identifier }; });
		if (RETRYABLE_CREATE.includes(result.kind)) return plan;
		return update(plan, (next) => pause(next, "parent_failed"));
	}

	function failStep(next: RolePlanRecord, n: number, code: string, reason: Exclude<RolePlanPauseReason, ""> = "step_failed") {
		next.steps[n] = { ...next.steps[n], state: "failed", failureCode: code.slice(0, 64) };
		pause(next, reason);
	}

	async function createStepIssue(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		if (step.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return update(plan, (next) => failStep(next, n, "create_unknown"));
		const retry = step.state === "creating";
		plan = await update(plan, (next) => { next.steps[n] = { ...step, state: "creating", attempts: step.attempts + 1 }; });
		const s = intentOf(plan, n);
		const result = await client(plan).createIssue({
			title: s.title, description: s.brief, assignee: { type: s.targetType, id: s.targetId },
			parentIssueId: plan.parent.issueId, stage: s.stage, ...(plan.intent.multicaProjectId ? { projectId: plan.intent.multicaProjectId } : {}),
		});
		const created = result.ok ? { id: result.data.id, identifier: result.data.identifier }
			: retry && result.kind === "duplicate" ? await adoptable(plan, result.duplicateIssueId, s.title, plan.parent.issueId) : null;
		if (created) return update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "running", issueId: created.id, identifier: created.identifier }; });
		if (!result.ok && RETRYABLE_CREATE.includes(result.kind)) return plan;
		return update(plan, (next) => failStep(next, n, result.ok ? "duplicate" : result.kind));
	}

	function delegationIntent(plan: RolePlanRecord, n: number): DelegationIntent {
		const s = intentOf(plan, n);
		const { serverKey, origin, workspaceId } = plan.intent.binding;
		return {
			binding: { serverKey, origin, workspaceId },
			payload: { agent_id: s.targetId, expected_runtime_id: s.runtimeId, source: { system: "ao", project_id: plan.projectId, task_id: `role-plan:${plan.planId}:${s.id}` }, task: { title: s.title, instructions: s.brief } },
		};
	}
	// Each delegation step is confirmed by the plan confirmation; its approval id is derived from it so a replay reuses the same request.
	const delegationApproval = (plan: RolePlanRecord, n: number, retry: number) => ({
		id: `${plan.confirmationId}/${plan.steps[n].id}${retry ? `/retry-${retry}` : ""}`, userId: plan.confirmedBy, at: plan.confirmedAt,
	});

	async function startDelegation(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		if (step.attempts >= MULTICA_ROLE_PLAN_MAX_CREATE_ATTEMPTS) return update(plan, (next) => failStep(next, n, "delegation_unavailable"));
		plan = await update(plan, (next) => { next.steps[n] = { ...step, state: "creating", attempts: step.attempts + 1 }; });
		let record: DelegationRecord;
		try {
			record = await options.delegations.human.confirmFromUserAction(delegationIntent(plan, n), delegationApproval(plan, n, 0));
		} catch (error) {
			if (TRANSIENT_DELEGATION_ERRORS.includes(message(error))) return plan;
			return update(plan, (next) => failStep(next, n, message(error) || "delegation_refused"));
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
		if (s.kind === "issue") {
			const result = await client(plan).createComment({
				kind: "mention", issueId: step.issueId, target: { type: s.targetType, id: s.targetId, label: s.targetLabel },
				content: "Please try this step again.", idempotencyKey: `role-plan-${plan.planId}-${step.id}-retry-${step.retries}`,
			});
			if (!result.ok && RETRYABLE_CREATE.includes(result.kind)) return plan;
			return update(plan, (next) => { if (result.ok) next.steps[n].failureCode = ""; else failStep(next, n, `retry_${result.kind}`); });
		}
		let record: DelegationRecord;
		try {
			record = await options.delegations.human.confirmFromUserAction(delegationIntent(plan, n), delegationApproval(plan, n, step.retries), step.delegationRequestId);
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
		const ours = issue.assigneeType === s.targetType && issue.assigneeId === s.targetId;
		const editedAway = !ours && plan.edits.every((e) => !(e.stepId === step.id && e.field === "assignee" && e.value === assignee));
		const done = issue.statusCategory === "done" || issue.status === "done";
		const cancelled = issue.statusCategory === "cancelled" || issue.status === "cancelled";
		if (done || cancelled || editedAway) {
			plan = await update(plan, (next) => {
				// A teammate's change is recorded and respected, never reverted.
				if (!ours) edit(next, step.id, "assignee", assignee);
				if (done) next.steps[n] = { ...next.steps[n], state: "succeeded", failureCode: "" };
				else if (cancelled) { edit(next, step.id, "status", issue.status); next.steps[n] = { ...next.steps[n], state: "cancelled" }; pause(next, "step_cancelled"); }
			});
			if (done || cancelled) return plan;
		}
		if (!ours) return plan;
		if (step.failureCode === RETRY_REQUESTED) return plan.state === "running" ? sendRetry(plan, n) : update(plan, (next) => failStep(next, n, "run_failed"));
		const runs = seen.runs.filter((r) => r.issueId === step.issueId);
		if (runs.some((r) => MULTICA_ACTIVE_TASK_STATUSES.includes(r.status) || r.retryPending || r.outcomeUnknown)) return plan;
		const latest = [...runs].sort((a, b) => (a.endedAt ?? a.startedAt ?? "").localeCompare(b.endedAt ?? b.startedAt ?? "")).at(-1);
		if (!latest || latest.status !== "failed" || latest.id === step.lastRunId) return plan;
		plan = await stepFailed(plan, n, latest.id, latest.failureReason ?? "run_failed");
		return plan.steps[n].failureCode === RETRY_REQUESTED ? sendRetry(plan, n) : plan;
	}

	async function observeDelegationStep(plan: RolePlanRecord, n: number): Promise<RolePlanRecord> {
		const step = plan.steps[n];
		if (step.failureCode === RETRY_REQUESTED) return plan.state === "running" ? sendRetry(plan, n) : update(plan, (next) => failStep(next, n, "run_failed"));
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
		return plan.steps[n].failureCode === RETRY_REQUESTED ? sendRetry(plan, n) : plan;
	}

	async function startSteps(plan: RolePlanRecord): Promise<RolePlanRecord> {
		const open = plan.intent.steps.filter((_, n) => plan.steps[n].state !== "succeeded").map((s) => s.stage);
		const stage = open.length ? Math.min(...open) : undefined;
		if (stage === undefined) return update(plan, (next) => { next.state = "completed"; });
		const members = plan.intent.steps.map((s, n) => ({ s, n })).filter(({ s }) => s.stage === stage);
		if (members.some(({ n }) => plan.steps[n].state === "failed" || plan.steps[n].state === "cancelled")) return update(plan, (next) => pause(next, "step_failed"));
		if (members.every(({ n }) => plan.steps[n].state === "pending")) {
			// Role targets are checked again before each stage opens.
			const current = await options.targetsCurrent(plan.intent, members.map(({ s }) => s));
			if (current === null) return plan;
			if (!current) return update(plan, (next) => pause(next, "target_changed"));
		}
		for (const { s, n } of members) {
			if (plan.state !== "running" || plan.steps[n].state !== "pending") continue;
			if (plan.steps.filter((x) => x.state === "creating" || x.state === "running").length >= plan.intent.limits.maxConcurrentRuns) break;
			plan = s.kind === "issue" ? await createStepIssue(plan, n) : await startDelegation(plan, n);
		}
		return plan;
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
		for (let n = 0; n < plan.steps.length; n++) {
			const step = plan.steps[n];
			if (step.state === "creating") {
				if (!running()) continue;
				plan = intentOf(plan, n).kind === "issue" ? await createStepIssue(plan, n) : await startDelegation(plan, n);
			} else if (step.state === "running") {
				plan = intentOf(plan, n).kind === "issue" ? await observeIssueStep(plan, n) : await observeDelegationStep(plan, n);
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

	async function stopPass(plan: RolePlanRecord): Promise<RolePlanRecord> {
		const stop = plan.stop;
		if (!stop) throw new Error("confirmation_required");
		if (plan.parent.issueId) await cancelRuns(plan, plan.parent.issueId).catch(() => false);
		for (let n = 0; n < plan.steps.length; n++) {
			const step = plan.steps[n];
			if (rolePlanStepEnded(step.state)) continue;
			let ended = true;
			if (step.state === "running" && step.issueId) {
				ended = await cancelRuns(plan, step.issueId).catch(() => false);
			} else if (step.state === "running" && step.delegationRequestId) {
				ended = await options.delegations.human.cancelFromUserAction(step.delegationRequestId, stop).then(() => true, () => false);
			}
			if (ended) plan = await update(plan, (next) => { next.steps[n] = { ...next.steps[n], state: "cancelled" }; });
		}
		if (plan.steps.every((s) => rolePlanStepEnded(s.state))) plan = await update(plan, (next) => { next.state = "stopped"; });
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
				if ((await options.targetsCurrent(intent, intent.steps)) !== true) throw new Error("target_changed");
				const record: RolePlanRecord = {
					planId: randomUUID(), projectId: draft.projectId, sessionId: draft.sessionId,
					confirmationId: by.id, confirmedBy: by.userId, confirmedAt: by.at,
					intent, intentHash: rolePlanIntentHash(intent), version: 0, state: "running", pauseReason: "",
					parent: { state: "pending", issueId: "", identifier: "", attempts: 0 },
					steps: intent.steps.map((s) => ({ id: s.id, state: "pending", issueId: "", identifier: "", delegationRequestId: "", attempts: 0, retries: 0, lastRunId: "", failureCode: "" })),
					failures: [], edits: [], stop: null,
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
