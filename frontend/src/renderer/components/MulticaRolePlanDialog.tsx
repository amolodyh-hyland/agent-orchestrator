import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	ROLE_PLAN_DEFAULT_LIMITS, ROLE_PLAN_FAILURE_CODES, ROLE_PLAN_LIMIT_BOUNDS,
	type RolePlanBridge, type RolePlanFailureCode, type RolePlanLimitsInput, type RolePlanPreview, type RolePlanPreviewRequest,
	type RolePlanResult, type RolePlanRoleOption, type RolePlanStepChange, type RolePlanStepDraft, type RolePlanView,
} from "../../shared/multica-role-plan-confirmation";
import type { MessageKey } from "../i18n/messages";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Textarea } from "./ui/textarea";

type StepRow = RolePlanStepDraft & { locked: boolean; state: string; replaceable: boolean; targetLabel: string };
type Editing = { planId: string; basedOn: string; title: string; replaces: Record<string, string> };

const FAILURE_LABELS: Record<RolePlanFailureCode, MessageKey> = {
	cancelled: "multica.rolePlans.failure.cancelled",
	confirmation_required: "multica.rolePlans.failure.confirmationRequired",
	role_runs_disabled: "multica.rolePlans.failure.roleRunsDisabled",
	role_unmapped: "multica.rolePlans.failure.roleUnmapped",
	mixed_targets: "multica.rolePlans.failure.mixedTargets",
	target_changed: "multica.rolePlans.failure.targetChanged",
	no_credential: "multica.rolePlans.failure.noCredential",
	connection_changed: "multica.rolePlans.failure.connectionChanged",
	invalid_limits: "multica.rolePlans.failure.invalidLimits",
	no_steps: "multica.rolePlans.failure.noSteps",
	too_many_steps: "multica.rolePlans.failure.tooManySteps",
	invalid_plan: "multica.rolePlans.failure.invalidPlan",
	invalid_step: "multica.rolePlans.failure.invalidStep",
	invalid_stage: "multica.rolePlans.failure.invalidStage",
	duplicate_step: "multica.rolePlans.failure.duplicateStep",
	plan_changed: "multica.rolePlans.failure.planChanged",
	plan_unchanged: "multica.rolePlans.failure.planUnchanged",
	plan_not_amendable: "multica.rolePlans.failure.planNotAmendable",
	invalid_replacement: "multica.rolePlans.failure.invalidReplacement",
	step_started: "multica.rolePlans.failure.stepStarted",
	plan_not_paused: "multica.rolePlans.failure.planNotPaused",
	parent_failed: "multica.rolePlans.failure.parentFailed",
	step_failed: "multica.rolePlans.failure.stepFailed",
	step_not_unresolved: "multica.rolePlans.failure.stepNotUnresolved",
	plan_not_found: "multica.rolePlans.failure.planNotFound",
	journal_unavailable: "multica.rolePlans.failure.journalUnavailable",
	journal_conflict: "multica.rolePlans.failure.journalConflict",
	session_mismatch: "multica.rolePlans.failure.sessionMismatch",
};
const PLAN_STATE_LABELS: Record<string, MessageKey> = {
	running: "multica.rolePlans.planState.running",
	paused: "multica.rolePlans.planState.paused",
	stopping: "multica.rolePlans.planState.stopping",
	stopped: "multica.rolePlans.planState.stopped",
	completed: "multica.rolePlans.planState.completed",
};
const PAUSE_LABELS: Record<string, MessageKey> = {
	breaker: "multica.rolePlans.pause.breaker",
	step_failed: "multica.rolePlans.pause.stepFailed",
	step_cancelled: "multica.rolePlans.pause.stepCancelled",
	target_changed: "multica.rolePlans.pause.targetChanged",
	parent_failed: "multica.rolePlans.pause.parentFailed",
};
const STEP_STATE_LABELS: Record<string, MessageKey> = {
	pending: "multica.rolePlans.stepState.pending",
	creating: "multica.rolePlans.stepState.creating",
	running: "multica.rolePlans.stepState.running",
	succeeded: "multica.rolePlans.stepState.succeeded",
	failed: "multica.rolePlans.stepState.failed",
	cancelled: "multica.rolePlans.stepState.cancelled",
};
const CHANGE_LABELS: Record<RolePlanStepChange, MessageKey> = {
	added: "multica.rolePlans.change.added",
	changed: "multica.rolePlans.change.changed",
	removed: "multica.rolePlans.change.removed",
	unchanged: "multica.rolePlans.change.unchanged",
};
const LIMIT_LABELS: Record<keyof RolePlanLimitsInput, MessageKey> = {
	maxSteps: "multica.rolePlans.limits.maxSteps",
	maxConcurrentRuns: "multica.rolePlans.limits.maxConcurrentRuns",
	freeRetries: "multica.rolePlans.limits.freeRetries",
	breakerFailures: "multica.rolePlans.limits.breakerFailures",
	breakerWindowMinutes: "multica.rolePlans.limits.breakerWindowMinutes",
};
const LIMIT_KEYS = Object.keys(LIMIT_LABELS) as (keyof RolePlanLimitsInput)[];
const isFailureCode = (code: string): code is RolePlanFailureCode => (ROLE_PLAN_FAILURE_CODES as readonly string[]).includes(code);

function nextStepId(rows: readonly { id: string }[]): string {
	let n = rows.length + 1;
	while (rows.some((row) => row.id === `step-${n}`)) n++;
	return `step-${n}`;
}

export function MulticaRolePlanDialog({ projectId, sessionId, bridge = window.ao?.multicaRolePlans }: { projectId: string; sessionId: string; bridge?: RolePlanBridge }) {
	const { t } = useTranslation();
	const enabled = useMulticaRoleRunsStore((state) => state.enabled);
	const failure = (code: string) => t(isFailureCode(code) ? FAILURE_LABELS[code] : "multica.rolePlans.failure.generic");
	const [open, setOpen] = useState(false);
	const [roles, setRoles] = useState<RolePlanRoleOption[]>([]);
	const [plans, setPlans] = useState<RolePlanView[]>([]);
	const [listError, setListError] = useState("");
	const [editing, setEditing] = useState<Editing | null>(null);
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [steps, setSteps] = useState<StepRow[]>([]);
	const [limits, setLimits] = useState<RolePlanLimitsInput>({ ...ROLE_PLAN_DEFAULT_LIMITS });
	const [preview, setPreview] = useState<RolePlanPreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const active = useRef<RolePlanPreview | null>(null);
	const generation = useRef(0);
	function invalidate() {
		generation.current++;
		if (active.current) void bridge?.cancelPreview(active.current.id);
		active.current = null;
		setPreview(null);
	}
	function resetDraft() {
		invalidate();
		setEditing(null); setTitle(""); setDescription(""); setSteps([]); setLimits({ ...ROLE_PLAN_DEFAULT_LIMITS }); setBusy(false);
	}
	useEffect(() => () => { generation.current++; if (active.current) void bridge?.cancelPreview(active.current.id); active.current = null; }, [bridge]);
	useEffect(() => bridge?.onResult(({ key, result }: { key: string; result: RolePlanResult }) => {
		if (active.current && key === active.current.id) {
			active.current = null;
			setPreview(null);
			setBusy(false);
			if (result.ok) { resetDraft(); setMessage(t("multica.rolePlans.confirmed")); } else setMessage(failure(result.code));
			return;
		}
		if (key.startsWith("action:")) setMessage(result.ok ? t("multica.rolePlans.actionDone") : failure(result.code));
	}), [bridge]);
	useEffect(() => {
		if (!preview) return;
		const timer = setTimeout(() => { invalidate(); setMessage(failure("confirmation_required")); }, Math.max(0, preview.expiresAt - Date.now()));
		return () => clearTimeout(timer);
	}, [preview]);
	useEffect(() => {
		if (!open || !bridge) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		async function refresh() {
			try {
				const result = await bridge!.list(projectId, sessionId);
				if (cancelled) return;
				if (result.ok) { setPlans(result.plans); setRoles(result.roles); setListError(""); } else setListError(result.code);
			} catch { if (!cancelled) setListError("journal_unavailable"); }
			if (!cancelled) timer = setTimeout(() => void refresh(), 2000);
		}
		void refresh();
		return () => { cancelled = true; clearTimeout(timer); };
	}, [open, bridge, projectId, sessionId]);
	function edit(next: () => void) { invalidate(); setMessage(""); next(); }
	function updateStep(id: string, patch: Partial<RolePlanStepDraft>) {
		edit(() => setSteps((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row))));
	}
	function addStep() {
		edit(() => setSteps((rows) => [...rows, { id: nextStepId(rows), stage: rows.at(-1)?.stage ?? 1, role: roles[0]?.role ?? "", title: "", brief: "", locked: false, state: "", replaceable: false, targetLabel: "" }]));
	}
	function replaceStep(row: StepRow) {
		const id = nextStepId(steps);
		const at = steps.findIndex((r) => r.id === row.id);
		const replacement: StepRow = { id, stage: row.stage, role: row.role, title: t("multica.rolePlans.replacementTitle", { title: row.title }), brief: row.brief, locked: false, state: "", replaceable: false, targetLabel: "" };
		edit(() => {
			setSteps([...steps.slice(0, at), { ...row, replaceable: false }, replacement, ...steps.slice(at + 1)]);
			setEditing((current) => (current ? { ...current, replaces: { ...current.replaces, [row.id]: id } } : current));
		});
	}
	function removeStep(id: string) {
		edit(() => {
			setSteps((rows) => rows.filter((row) => row.id !== id));
			setEditing((current) => {
				if (!current) return current;
				const replaces = Object.fromEntries(Object.entries(current.replaces).filter(([, to]) => to !== id));
				return { ...current, replaces };
			});
		});
	}
	function startChange(plan: RolePlanView) {
		resetDraft(); setMessage("");
		setEditing({ planId: plan.planId, basedOn: plan.intentHash, title: plan.title, replaces: {} });
		setLimits({ ...plan.limits });
		setSteps(plan.steps.map((s) => ({
			id: s.id, stage: s.stage, role: s.role, title: s.title, brief: s.brief, locked: s.state !== "pending", state: s.state,
			replaceable: (s.state === "failed" || s.state === "cancelled") && !s.replacedBy, targetLabel: s.targetLabel,
		})));
	}
	async function buildPreview() {
		invalidate();
		const version = generation.current;
		const drafted = steps.map(({ id, stage, role, title: stepTitle, brief }) => ({ id, stage, role, title: stepTitle, brief }));
		const request: RolePlanPreviewRequest = editing
			? { kind: "amend", change: { planId: editing.planId, basedOn: editing.basedOn, steps: drafted, limits, replaces: editing.replaces } }
			: { kind: "create", draft: { projectId, sessionId, title, description, steps: drafted, limits } };
		setBusy(true); setMessage("");
		try {
			const result = await bridge!.preview(request);
			if (generation.current !== version) { if (result.ok && "preview" in result) void bridge?.cancelPreview(result.preview.id); return; }
			if (result.ok && "preview" in result) { active.current = result.preview; setPreview(result.preview); }
			else if (!result.ok) setMessage(failure(result.code));
		} catch { setMessage(t("multica.rolePlans.previewFailed")); }
		finally { if (generation.current === version) setBusy(false); }
	}
	if (!bridge || !enabled) return null;
	return <>
		<Button variant="ghost" size="sm" onClick={() => setOpen(true)}>{t("multica.rolePlans.open")}</Button>
		<Dialog open={open} onOpenChange={(value) => { if (!value) { resetDraft(); setMessage(""); } setOpen(value); }}>
			<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl" showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>{t("multica.rolePlans.title")}</DialogTitle>
					<DialogDescription>{t("multica.rolePlans.description")}</DialogDescription>
				</DialogHeader>
				<div className="grid gap-4">
					{listError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{failure(listError)}</p> : null}
					{plans.length > 0 ? <section className="grid gap-3" aria-label={t("multica.rolePlans.activePlans")}>
						{plans.map((plan) => <div key={plan.planId} className="grid gap-2 rounded-md border border-border p-3">
							<div className="flex flex-wrap items-center gap-2">
								<span className="text-sm font-medium text-foreground">{plan.title}</span>
								{plan.parentIdentifier ? <span className="font-mono text-caption text-muted-foreground">{plan.parentIdentifier}</span> : null}
								<Badge variant={plan.state === "paused" || plan.state === "stopping" ? "warning" : "neutral"}>{PLAN_STATE_LABELS[plan.state] ? t(PLAN_STATE_LABELS[plan.state]) : plan.state}</Badge>
							</div>
							{plan.state === "paused" && plan.pauseReason ? <p role="status" className="text-xs text-muted-foreground">{PAUSE_LABELS[plan.pauseReason] ? t(PAUSE_LABELS[plan.pauseReason]) : plan.pauseReason}</p> : null}
							{plan.state === "stopping" ? <p role="status" className="text-xs text-muted-foreground">{t("multica.rolePlans.stoppingHint")}</p> : null}
							<ul className="grid gap-1">
								{plan.steps.map((step) => <li key={step.id} className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
									<span>{t("multica.rolePlans.stepSummary", { stage: step.stage, title: step.title, role: step.role, target: step.targetLabel })}</span>
									{step.identifier ? <span className="font-mono text-caption">{step.identifier}</span> : null}
									<Badge variant={step.state === "failed" ? "error" : step.state === "succeeded" ? "success" : "neutral"}>{STEP_STATE_LABELS[step.state] ? t(STEP_STATE_LABELS[step.state]) : step.state}</Badge>
									{plan.state === "stopping" && step.failureCode === "stop_unresolved" ? <>
										<span>{t("multica.rolePlans.stopUnresolved")}</span>
										<Button variant="outline" size="sm" data-role-plan-action="resolve" data-role-plan-id={plan.planId} data-role-plan-step-id={step.id}>{t("multica.rolePlans.resolve")}</Button>
									</> : step.failureCode ? <span className="font-mono text-caption">{step.failureCode}</span> : null}
								</li>)}
							</ul>
							<div className="flex flex-wrap gap-2">
								{plan.state === "running" || plan.state === "paused" ? <Button variant="outline" size="sm" onClick={() => startChange(plan)}>{t("multica.rolePlans.change")}</Button> : null}
								{plan.state === "paused" ? <Button variant="outline" size="sm" data-role-plan-action="resume" data-role-plan-id={plan.planId}>{t("multica.rolePlans.resume")}</Button> : null}
								{plan.state === "running" || plan.state === "paused" ? <Button variant="outline" size="sm" data-role-plan-action="stop" data-role-plan-id={plan.planId}>{t("multica.rolePlans.stop")}</Button> : null}
							</div>
						</div>)}
					</section> : null}
					<section className="grid gap-3" aria-label={editing ? t("multica.rolePlans.changeSection") : t("multica.rolePlans.newPlan")}>
						{editing ? <p className="text-sm text-foreground">{t("multica.rolePlans.changing", { title: editing.title })}</p> : <>
							<Label className="grid gap-1">{t("multica.rolePlans.planTitle")}<Input value={title} disabled={busy} onChange={(event) => { const value = event.target.value; edit(() => setTitle(value)); }} /></Label>
							<Label className="grid gap-1">{t("multica.rolePlans.planDescription")}<Textarea value={description} disabled={busy} onChange={(event) => { const value = event.target.value; edit(() => setDescription(value)); }} /></Label>
						</>}
						{roles.length === 0 ? <p role="status" className="text-xs text-muted-foreground">{t("multica.rolePlans.noRoles")}</p> : null}
						{steps.map((row, n) => <fieldset key={row.id} className="grid gap-2 rounded-md border border-border p-3" aria-label={t("multica.rolePlans.stepLabel", { number: n + 1 })}>
							<div className="flex flex-wrap items-center gap-2">
								<span className="font-mono text-caption text-muted-foreground">{row.id}</span>
								{row.locked ? <Badge>{STEP_STATE_LABELS[row.state] ? t(STEP_STATE_LABELS[row.state]) : row.state}</Badge> : null}
							</div>
							{row.locked ? <p className="text-xs text-muted-foreground">{t("multica.rolePlans.stepSummary", { stage: row.stage, title: row.title, role: row.role, target: row.targetLabel })}</p> : <>
								<div className="grid grid-cols-2 gap-2">
									<Label className="grid gap-1">{t("multica.rolePlans.stage")}<Input type="number" min={1} value={row.stage} disabled={busy} onChange={(event) => updateStep(row.id, { stage: Number(event.target.value) })} /></Label>
									<Label className="grid gap-1">{t("multica.rolePlans.role")}
										<Select value={row.role} onValueChange={(role) => updateStep(row.id, { role })} disabled={busy || roles.length === 0}>
											<SelectTrigger aria-label={t("multica.rolePlans.role")}><SelectValue placeholder={t("multica.rolePlans.chooseRole")} /></SelectTrigger>
											<SelectContent position="popper" side="bottom" align="start" sideOffset={4}>
												{roles.map((role) => <SelectItem key={role.role} value={role.role}>{t("multica.rolePlans.roleOption", { role: role.role, target: role.targetLabel })}</SelectItem>)}
											</SelectContent>
										</Select>
									</Label>
								</div>
								<Label className="grid gap-1">{t("multica.rolePlans.stepTitle")}<Input value={row.title} disabled={busy} onChange={(event) => updateStep(row.id, { title: event.target.value })} /></Label>
								<Label className="grid gap-1">{t("multica.rolePlans.brief")}<Textarea value={row.brief} disabled={busy} onChange={(event) => updateStep(row.id, { brief: event.target.value })} /></Label>
								<Button variant="ghost" size="sm" className="justify-self-start" disabled={busy} onClick={() => removeStep(row.id)}>{t("multica.rolePlans.removeStep")}</Button>
							</>}
							{row.replaceable && editing ? <Button variant="outline" size="sm" className="justify-self-start" disabled={busy} onClick={() => replaceStep(row)}>{t("multica.rolePlans.replaceStep")}</Button> : null}
						</fieldset>)}
						<Button variant="outline" size="sm" className="justify-self-start" disabled={busy || roles.length === 0} onClick={addStep}>{t("multica.rolePlans.addStep")}</Button>
						<div className="grid grid-cols-2 gap-2">
							{LIMIT_KEYS.map((key) => <Label key={key} className="grid gap-1">{t(LIMIT_LABELS[key])}
								<Input type="number" min={ROLE_PLAN_LIMIT_BOUNDS[key][0]} max={ROLE_PLAN_LIMIT_BOUNDS[key][1]} value={limits[key]} disabled={busy}
									onChange={(event) => { const value = Number(event.target.value); edit(() => setLimits((current) => ({ ...current, [key]: value }))); }} />
							</Label>)}
						</div>
					</section>
					{preview ? <section className="grid gap-2 text-sm" aria-label={t("multica.rolePlans.preview")}>
						<dl className="grid gap-1">
							<dt className="text-xs text-muted-foreground">{t("multica.rolePlans.destination")}</dt><dd className="break-all">{preview.serverOrigin} ({preview.serverKey}) / {preview.workspaceId}</dd>
							<dt className="text-xs text-muted-foreground">{t("multica.rolePlans.planTitle")}</dt><dd>{preview.title}</dd>
							<dt className="text-xs text-muted-foreground">{t("multica.rolePlans.limitsHeading")}{preview.limitsChanged ? ` (${t("multica.rolePlans.change.changed")})` : ""}</dt>
							<dd>{LIMIT_KEYS.map((key) => `${t(LIMIT_LABELS[key])}: ${preview.limits[key]}`).join(", ")}</dd>
						</dl>
						<ul className="grid gap-2">
							{preview.steps.map((step) => <li key={step.id} className="grid gap-1 rounded-md border border-border p-2">
								<div className="flex flex-wrap items-center gap-2">
									<span>{t("multica.rolePlans.stepSummary", { stage: step.stage, title: step.title, role: step.role, target: step.targetLabel })}</span>
									{preview.kind === "amend" ? <Badge variant={step.change === "unchanged" ? "neutral" : "warning"}>{t(CHANGE_LABELS[step.change])}</Badge> : null}
								</div>
								{step.replaces ? <span className="text-xs text-muted-foreground">{t("multica.rolePlans.replaces", { step: step.replaces })}</span> : null}
								<p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{step.brief}</p>
							</li>)}
						</ul>
						<Button data-role-plan-preview-id={preview.id} data-role-plan-preview-hash={preview.hash}>{preview.kind === "amend" ? t("multica.rolePlans.confirmChange") : t("multica.rolePlans.confirm")}</Button>
					</section> : <Button disabled={busy || steps.length === 0} onClick={() => void buildPreview()}>{busy ? t("multica.rolePlans.preparing") : t("multica.rolePlans.previewAction")}</Button>}
					{message ? <p role="status" className="text-xs text-muted-foreground">{message}</p> : null}
					{editing ? <Button variant="outline" onClick={() => { resetDraft(); setMessage(""); }}>{t("multica.rolePlans.discardChange")}</Button> : null}
					<Button variant="secondary" onClick={() => { resetDraft(); setMessage(""); setOpen(false); }}>{t("multica.rolePlans.cancel")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	</>;
}
