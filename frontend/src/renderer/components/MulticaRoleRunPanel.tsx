import { ExternalLink } from "@/components/app-icons";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { multicaRunCardView, type AwarenessState, type MulticaRunCardState } from "../../shared/multica-awareness";
import type { MulticaStatusTone } from "../../shared/multica-session-status";
import { ROLE_PLAN_ACTION_FAILURE_CODES, type RolePlanBridge } from "../../shared/multica-role-plan-confirmation";
import { rolePlanStages, type RolePlanStepView, type RolePlanView, type RolePlanViewBridge, type RolePlanViewState, type RolePlanViewStepState } from "../../shared/multica-role-plan-view";
import type { MessageKey } from "../i18n/messages";
import { formatSince, toneDotClass } from "../lib/multica-awareness-format";
import { isAwarenessActive, isAwarenessStale } from "../lib/multica-who";
import { aoBridge } from "../lib/bridge";
import { cn } from "../lib/utils";
import { useMulticaAwarenessStore } from "../stores/multica-awareness-store";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { MulticaRolePlanChangeButton } from "./MulticaRolePlanDialog";

const planStates: Record<RolePlanViewState, { key: MessageKey; tone: MulticaStatusTone }> = {
	running: { key: "multica.roleRunPanel.plan.running", tone: "working" },
	paused: { key: "multica.roleRunPanel.plan.paused", tone: "pending" },
	stopping: { key: "multica.roleRunPanel.plan.stopping", tone: "pending" },
	stopped: { key: "multica.roleRunPanel.plan.stopped", tone: "done" },
	completed: { key: "multica.roleRunPanel.plan.completed", tone: "ready" },
};

const stepStates: Record<RolePlanViewStepState, { key: MessageKey; tone: MulticaStatusTone }> = {
	pending: { key: "multica.roleRunPanel.step.pending", tone: "pending" },
	creating: { key: "multica.roleRunPanel.step.creating", tone: "working" },
	running: { key: "multica.roleRunPanel.step.running", tone: "working" },
	succeeded: { key: "multica.roleRunPanel.step.succeeded", tone: "ready" },
	failed: { key: "multica.roleRunPanel.step.failed", tone: "attention" },
	cancelled: { key: "multica.roleRunPanel.step.cancelled", tone: "done" },
};

const pauseReasons: Record<string, MessageKey> = {
	breaker: "multica.roleRunPanel.pause.breaker",
	step_failed: "multica.roleRunPanel.pause.step_failed",
	step_cancelled: "multica.roleRunPanel.pause.step_cancelled",
	target_changed: "multica.roleRunPanel.pause.target_changed",
	parent_failed: "multica.roleRunPanel.pause.parent_failed",
};

type ActionFailureCode = (typeof ROLE_PLAN_ACTION_FAILURE_CODES)[number];
const actionFailures: Record<Exclude<ActionFailureCode, "cancelled">, MessageKey> = {
	confirmation_required: "multica.roleRunPanel.failure.confirmationRequired",
	role_runs_disabled: "multica.rolePlans.failure.roleRunsDisabled",
	target_changed: "multica.roleRunPanel.failure.targetChanged",
	plan_changed: "multica.roleRunPanel.failure.planChanged",
	plan_not_paused: "multica.rolePlans.failure.planNotPaused",
	parent_failed: "multica.rolePlans.failure.parentFailed",
	step_failed: "multica.rolePlans.failure.stepFailed",
	step_not_unresolved: "multica.rolePlans.failure.stepNotUnresolved",
	plan_not_found: "multica.rolePlans.failure.planNotFound",
	journal_unavailable: "multica.rolePlans.failure.journalUnavailable",
	journal_conflict: "multica.rolePlans.failure.journalConflict",
	plan_not_steerable: "multica.roleRunPanel.failure.planNotSteerable",
	invalid_steer: "multica.roleRunPanel.failure.invalidSteer",
	steer_failed: "multica.roleRunPanel.failure.steerFailed",
};
const actionFailureKey = (code: string): MessageKey => actionFailures[code as keyof typeof actionFailures] ?? "multica.rolePlans.failure.generic";

type PanelBridge = RolePlanViewBridge & Partial<Pick<RolePlanBridge, "onActionResult" | "steerPreview">>;

const runStates: Record<MulticaRunCardState, MessageKey> = {
	queued: "multica.awareness.run.queued",
	starting: "multica.awareness.run.starting",
	running: "multica.awareness.run.running",
	waiting_folder: "multica.awareness.run.waiting_folder",
	retrying: "multica.awareness.run.retrying",
	finished: "multica.awareness.run.finished",
	ended: "multica.awareness.run.ended",
	failed: "multica.awareness.run.failed",
	cancelled: "multica.awareness.run.cancelled",
};

function useNow(active: boolean, intervalMs = 30_000): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [active, intervalMs]);
	return now;
}

function workspaceSlug(state: AwarenessState, plan: RolePlanView): string {
	return state.servers.find((server) => server.serverKey === plan.serverKey)?.workspaces.find((workspace) => workspace.workspaceId === plan.workspaceId)?.slug ?? "";
}

/** The newest Multica run on the step's issue, from the live read model. */
function latestRun(state: AwarenessState, plan: RolePlanView, issueId: string) {
	if (!issueId) return null;
	let latest: AwarenessState["runs"][number] | null = null;
	for (const run of state.runs) {
		if (run.serverKey !== plan.serverKey || run.issueId !== issueId) continue;
		if (!latest || (run.startedAt ?? "") > (latest.startedAt ?? "")) latest = run;
	}
	return latest;
}

function StateDot({ tone, label }: { tone: MulticaStatusTone; label: string }) {
	return (
		<span className="inline-flex shrink-0 items-center gap-1">
			<span className={cn("size-2 rounded-full", toneDotClass[tone])} aria-hidden="true" />
			{label}
		</span>
	);
}

/**
 * Role runs of this session: each plan's stages and steps with their Multica
 * issues and run state. Read-only; stop, resume and resolve are trusted clicks
 * that main confirms natively. While "Multica role runs" is off it shows only
 * when a plan is unfinished, so it can still be stopped and resolved.
 */
export function MulticaRoleRunPanel({ projectId, sessionId, bridge = window.ao?.multicaRolePlans }: { projectId: string; sessionId: string; bridge?: PanelBridge }) {
	const { t } = useTranslation();
	const enabled = useMulticaRoleRunsStore((store) => store.enabled);
	const loadEnabled = useMulticaRoleRunsStore((store) => store.load);
	const [open, setOpen] = useState(false);

	const unfinished = useUnfinishedPlans(projectId, sessionId, enabled ? undefined : bridge);

	useEffect(() => {
		void loadEnabled();
	}, [loadEnabled]);

	if (!bridge || (!enabled && !unfinished)) return null;
	return (
		<>
			<Button variant="ghost" size="sm" type="button" onClick={() => setOpen(true)}>
				{t("multica.roleRunPanel.open")}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>{t("multica.roleRunPanel.title")}</DialogTitle>
						<DialogDescription>{t("multica.roleRunPanel.description")}</DialogDescription>
					</DialogHeader>
					{open ? <RoleRunPlans projectId={projectId} sessionId={sessionId} bridge={bridge} enabled={enabled} /> : null}
				</DialogContent>
			</Dialog>
		</>
	);
}

const unfinishedStates: ReadonlySet<RolePlanView["state"]> = new Set(["running", "paused", "stopping"]);

/** Whether the session has a plan that still needs stopping or resolving; only watched while `bridge` is given. */
function useUnfinishedPlans(projectId: string, sessionId: string, bridge: RolePlanViewBridge | undefined): boolean {
	const [unfinished, setUnfinished] = useState(false);
	useEffect(() => {
		if (!bridge) return;
		let cancelled = false;
		async function refresh() {
			const result = await bridge!.status(projectId, sessionId).catch(() => null);
			if (!cancelled && result?.ok) setUnfinished(result.plans.some((plan) => unfinishedStates.has(plan.state)));
		}
		void refresh();
		const unsubscribe = bridge.onChanged((event) => {
			if (event.projectId === projectId && event.sessionId === sessionId) void refresh();
		});
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [bridge, projectId, sessionId]);
	return unfinished;
}

function RoleRunPlans({ projectId, sessionId, bridge, enabled }: { projectId: string; sessionId: string; bridge: PanelBridge; enabled: boolean }) {
	const { t } = useTranslation();
	const awareness = useMulticaAwarenessStore((store) => store.state);
	const loadAwareness = useMulticaAwarenessStore((store) => store.load);
	const [plans, setPlans] = useState<RolePlanView[] | null>(null);
	const [failed, setFailed] = useState(false);
	const [actionFailure, setActionFailure] = useState<{ planId: string; code: string } | null>(null);
	const [attempt, setAttempt] = useState(0);
	const now = useNow(true);

	useEffect(() => {
		void loadAwareness();
	}, [loadAwareness]);

	useEffect(() => {
		let cancelled = false;
		let request = 0;
		async function refresh() {
			const current = ++request;
			try {
				const result = await bridge.status(projectId, sessionId);
				if (cancelled || current !== request) return;
				if (result.ok) {
					setPlans(result.plans);
					setFailed(false);
				} else setFailed(true);
			} catch {
				if (!cancelled && current === request) setFailed(true);
			}
		}
		void refresh();
		const unsubscribe = bridge.onChanged((event) => {
			if (event.projectId === projectId && event.sessionId === sessionId) void refresh();
		});
		const unsubscribeAction = bridge.onActionResult?.(({ planId, result }) => {
			if (result.ok) setActionFailure((current) => (current?.planId === planId ? null : current));
			else if (result.code !== "cancelled") setActionFailure({ planId, code: result.code });
			void refresh();
		});
		return () => {
			cancelled = true;
			unsubscribe();
			unsubscribeAction?.();
		};
	}, [bridge, projectId, sessionId, attempt]);

	const live = isAwarenessActive(awareness) && !isAwarenessStale(awareness);

	return (
		<div className="grid gap-3" data-testid="multica-role-run-panel">
			{failed ? (
				<div role="alert" className="flex items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
					<span className="min-w-0 flex-1">{t("multica.roleRunPanel.loadFailed")}</span>
					<Button type="button" size="sm" variant="quiet" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>
						{t("multica.roleRunPanel.retry")}
					</Button>
				</div>
			) : null}
			{!enabled ? (
				<p role="status" className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning" data-testid="multica-role-run-off">
					{t("multica.roleRunPanel.roleRunsOff")}
				</p>
			) : null}
			{plans && plans.length > 0 && !live ? (
				<p role="status" className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning" data-testid="multica-role-run-not-live">
					{t("multica.roleRunPanel.notLive")}
				</p>
			) : null}
			{plans === null && !failed ? <p className="text-xs text-muted-foreground">{t("multica.roleRunPanel.loading")}</p> : null}
			{plans && plans.length === 0 ? <p className="text-xs text-muted-foreground">{t("multica.roleRunPanel.empty")}</p> : null}
			{plans?.map((plan) => <RoleRunPlan key={plan.planId} projectId={projectId} sessionId={sessionId} plan={plan} awareness={awareness} now={now} enabled={enabled} bridge={bridge} actionFailure={actionFailure?.planId === plan.planId ? actionFailure.code : ""} />)}
		</div>
	);
}

function OpenIssueLink({ plan, awareness, identifier, onFailed }: { plan: RolePlanView; awareness: AwarenessState; identifier: string; onFailed: (failed: boolean) => void }) {
	const { t } = useTranslation();
	return (
		<Button
			type="button"
			variant="link"
			size="none"
			className="shrink-0 gap-1 font-mono text-primary no-underline hover:text-primary hover:underline"
			aria-label={t("multica.links.open", { issue: identifier })}
			onClick={async () => {
				const opened = await aoBridge.multicaAwareness.openIssue({ serverKey: plan.serverKey, workspaceSlug: workspaceSlug(awareness, plan), identifier }).catch(() => false);
				onFailed(!opened);
			}}
		>
			<ExternalLink className="size-icon-xs" aria-hidden="true" />
			{identifier}
		</Button>
	);
}

function RoleRunPlan({ projectId, sessionId, plan, awareness, now, enabled, bridge, actionFailure }: { projectId: string; sessionId: string; plan: RolePlanView; awareness: AwarenessState; now: number; enabled: boolean; bridge: PanelBridge; actionFailure: string }) {
	const { t, i18n } = useTranslation();
	const [openFailed, setOpenFailed] = useState(false);
	const stages = useMemo(() => rolePlanStages(plan), [plan]);
	const state = planStates[plan.state];
	const canStop = plan.state === "running" || plan.state === "paused";
	const pauseKey = pauseReasons[plan.pauseReason];

	return (
		<section className="grid gap-2 rounded-md border border-border bg-background px-3 py-2.5 text-xs" aria-label={plan.title} data-plan-state={plan.state}>
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={plan.title}>
					{plan.title}
				</h3>
				<StateDot tone={state.tone} label={t(state.key)} />
				{plan.parent.identifier ? <OpenIssueLink plan={plan} awareness={awareness} identifier={plan.parent.identifier} onFailed={setOpenFailed} /> : null}
				{plan.confirmedAt ? <span className="text-muted-foreground">{formatSince(plan.confirmedAt, now, i18n.language)}</span> : null}
			</div>
			{plan.handover ? <p className="text-muted-foreground">{t("multica.roleRunPanel.handoverHint")}</p> : null}
			{plan.state === "paused" ? (
				<p role="status" className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">
					{pauseKey ? t(pauseKey) : t("multica.roleRunPanel.pause.other")}
				</p>
			) : null}
			{plan.state === "stopping" ? (
				<p role="status" className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">
					{t("multica.roleRunPanel.stoppingHint")}
				</p>
			) : null}
			{actionFailure ? (
				<p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
					{t(actionFailureKey(actionFailure))}
				</p>
			) : null}
			{openFailed ? (
				<p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
					{t("multica.awareness.openFailed")}
				</p>
			) : null}
			{stages.map((stage) => (
				<div key={stage.stage} className="grid gap-1">
					<h4 className="text-caption font-medium text-muted-foreground">{t("multica.roleRunPanel.stage", { stage: stage.stage })}</h4>
					<ul className="grid gap-1">
						{stage.steps.map((step) => (
							<RoleRunStep key={step.id} plan={plan} step={step} awareness={awareness} now={now} onOpenFailed={setOpenFailed} />
						))}
					</ul>
				</div>
			))}
			{enabled && plan.handover && canStop && plan.steps[0]?.state === "running" && bridge.steerPreview ? <SteerHandover plan={plan} bridge={bridge} /> : null}
			{canStop ? (
				<div className="flex flex-wrap justify-end gap-2 pt-1">
					{enabled && !plan.handover ? <MulticaRolePlanChangeButton projectId={projectId} sessionId={sessionId} planId={plan.planId} /> : null}
					{plan.state === "paused" && enabled ? (
						<Button size="sm" variant="outline" data-role-plan-action="resume" data-role-plan-id={plan.planId} data-role-plan-version={plan.version}>
							{t("multica.roleRunPanel.resume")}
						</Button>
					) : null}
					{canStop ? (
						<Button size="sm" variant="destructive" data-role-plan-action="stop" data-role-plan-id={plan.planId} data-role-plan-version={plan.version}>
							{t("multica.roleRunPanel.stop")}
						</Button>
					) : null}
				</div>
			) : null}
		</section>
	);
}

/** A comment for the Chief of Staff on the hand-over issue: main shows its exact text in a native confirmation before posting it. */
function SteerHandover({ plan, bridge }: { plan: RolePlanView; bridge: PanelBridge }) {
	const { t } = useTranslation();
	const [text, setText] = useState("");
	const [steerId, setSteerId] = useState("");
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState("");

	useEffect(() => bridge.onActionResult?.(({ planId, action, result }) => {
		if (planId !== plan.planId || action !== "steer") return;
		setSteerId("");
		if (result.ok) setText("");
	}), [bridge, plan.planId]);

	async function prepare() {
		setBusy(true);
		setFailure("");
		try {
			const result = await bridge.steerPreview!(plan.planId, text);
			if (result.ok) setSteerId(result.id);
			else setFailure(result.code);
		} catch {
			setFailure("steer_failed");
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="grid gap-2 pt-1" data-testid="multica-role-run-steer">
			<Label className="grid gap-1">
				{t("multica.roleRunPanel.steer.label", { name: plan.steps[0]?.targetLabel ?? "" })}
				<Textarea value={text} disabled={busy} placeholder={t("multica.roleRunPanel.steer.placeholder")} onChange={(event) => { setText(event.target.value); setSteerId(""); setFailure(""); }} />
			</Label>
			<p className="text-muted-foreground">{t("multica.roleRunPanel.steer.hint")}</p>
			{failure ? (
				<p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
					{t(actionFailureKey(failure))}
				</p>
			) : null}
			<div className="flex justify-end">
				{steerId ? (
					<Button size="sm" data-role-plan-action="steer" data-role-plan-id={plan.planId} data-role-plan-version={plan.version} data-role-plan-steer-id={steerId}>
						{t("multica.roleRunPanel.steer.post")}
					</Button>
				) : (
					<Button size="sm" variant="outline" type="button" disabled={busy || !text.trim()} onClick={() => void prepare()}>
						{t("multica.roleRunPanel.steer.prepare")}
					</Button>
				)}
			</div>
		</div>
	);
}

function RoleRunStep({ plan, step, awareness, now, onOpenFailed }: { plan: RolePlanView; step: RolePlanStepView; awareness: AwarenessState; now: number; onOpenFailed: (failed: boolean) => void }) {
	const { t, i18n } = useTranslation();
	const state = stepStates[step.state];
	const run = latestRun(awareness, plan, step.issueId);
	const runView = run ? multicaRunCardView(run, now) : null;
	const target = step.targetType === "squad" ? t("multica.roleRunPanel.target.squad", { name: step.targetLabel }) : t("multica.roleRunPanel.target.agent", { name: step.targetLabel });

	return (
		<li className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-surface px-2.5 py-1.5" data-step-state={step.state}>
			<StateDot tone={state.tone} label={t(state.key)} />
			<span className="min-w-0 flex-1 truncate text-foreground" title={step.title}>
				{step.title}
			</span>
			<span className="truncate text-muted-foreground">
				{step.role} · {target}
			</span>
			{runView ? <span className="text-muted-foreground">{t("multica.roleRunPanel.run", { state: t(runStates[runView.state]) })}</span> : null}
			{step.retries > 0 ? <span className="text-muted-foreground">{t("multica.roleRunPanel.retries", { count: step.retries })}</span> : null}
			{step.identifier ? <OpenIssueLink plan={plan} awareness={awareness} identifier={step.identifier} onFailed={onOpenFailed} /> : null}
			{step.startedAt ? <span className="text-muted-foreground">{formatSince(step.startedAt, now, i18n.language)}</span> : null}
			{step.failureCode && step.state === "failed" ? <span className="w-full font-mono text-caption text-error">{step.failureCode}</span> : null}
			{plan.state === "stopping" && step.failureCode === "stop_unresolved" ? (
				<Button size="sm" variant="outline" data-role-plan-action="resolve" data-role-plan-id={plan.planId} data-role-plan-version={plan.version} data-role-plan-step-id={step.id}>
					{t("multica.roleRunPanel.resolve")}
				</Button>
			) : null}
		</li>
	);
}
