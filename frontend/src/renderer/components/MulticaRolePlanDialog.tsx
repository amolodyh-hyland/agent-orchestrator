import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	ROLE_PLAN_DEFAULT_LIMITS, ROLE_PLAN_FAILURE_CODES, ROLE_PLAN_LIMIT_BOUNDS,
	type RolePlanBridge, type RolePlanChangeStep, type RolePlanConfirmResult, type RolePlanFailureCode, type RolePlanLimitsInput, type RolePlanPreview,
	type RolePlanPreviewResult, type RolePlanRoleOption, type RolePlanStepChange, type RolePlanStepDraft,
} from "../../shared/multica-role-plan-confirmation";
import type { MessageKey } from "../i18n/messages";
import { apiClient } from "../lib/api-client";
import { useRolePlanChangeStore } from "../stores/multica-role-plan-change-store";
import { useMulticaRoleRunsStore } from "../stores/multica-role-runs-store";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Textarea } from "./ui/textarea";

// In change mode a started step is shown as confirmed; only a pending one can be edited.
type StepRow = RolePlanStepDraft & Partial<Pick<RolePlanChangeStep, "locked" | "state" | "identifier" | "replaceable" | "targetLabel">>;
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
	plan_not_paused: "multica.rolePlans.failure.planNotPaused",
	parent_failed: "multica.rolePlans.failure.parentFailed",
	step_failed: "multica.rolePlans.failure.stepFailed",
	step_not_unresolved: "multica.rolePlans.failure.stepNotUnresolved",
	plan_not_found: "multica.rolePlans.failure.planNotFound",
	journal_unavailable: "multica.rolePlans.failure.journalUnavailable",
	journal_conflict: "multica.rolePlans.failure.journalConflict",
	session_mismatch: "multica.rolePlans.failure.sessionMismatch",
	plan_not_steerable: "multica.roleRunPanel.failure.planNotSteerable",
	invalid_steer: "multica.roleRunPanel.failure.invalidSteer",
	steer_failed: "multica.roleRunPanel.failure.steerFailed",
	plan_unchanged: "multica.rolePlans.failure.planUnchanged",
	plan_not_amendable: "multica.rolePlans.failure.planNotAmendable",
	invalid_replacement: "multica.rolePlans.failure.invalidReplacement",
	step_started: "multica.rolePlans.failure.stepStarted",
};
const CHANGE_LABELS: Record<RolePlanStepChange, MessageKey> = {
	added: "multica.rolePlans.change.added",
	changed: "multica.rolePlans.change.changed",
	removed: "multica.rolePlans.change.removed",
	unchanged: "multica.rolePlans.change.unchanged",
};
const STEP_STATE_LABELS: Record<string, MessageKey> = {
	creating: "multica.rolePlans.stepState.creating",
	running: "multica.rolePlans.stepState.running",
	succeeded: "multica.rolePlans.stepState.succeeded",
	failed: "multica.rolePlans.stepState.failed",
	cancelled: "multica.rolePlans.stepState.cancelled",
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

/** Opens the session's role plan dialog in change mode for a running or paused plan. */
export function MulticaRolePlanChangeButton({ projectId, sessionId, planId, bridge = window.ao?.multicaRolePlans }: { projectId: string; sessionId: string; planId: string; bridge?: RolePlanBridge }) {
	const { t } = useTranslation();
	const enabled = useMulticaRoleRunsStore((state) => state.enabled);
	const openChange = useRolePlanChangeStore((state) => state.openChange);
	if (!bridge?.changeDraft || !enabled) return null;
	return <Button variant="outline" size="sm" onClick={() => openChange({ projectId, sessionId, planId })}>{t("multica.rolePlans.changePlan")}</Button>;
}

export function MulticaRolePlanDialog({ projectId, sessionId, bridge = window.ao?.multicaRolePlans }: { projectId: string; sessionId: string; bridge?: RolePlanBridge }) {
	const { t } = useTranslation();
	const enabled = useMulticaRoleRunsStore((state) => state.enabled);
	const failure = (code: string) => t(isFailureCode(code) ? FAILURE_LABELS[code] : "multica.rolePlans.failure.generic");
	const [open, setOpen] = useState(false);
	const [roles, setRoles] = useState<RolePlanRoleOption[]>([]);
	const [rolesError, setRolesError] = useState("");
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [mode, setMode] = useState<"roles" | "handover">("roles");
	const [handoverRole, setHandoverRole] = useState("");
	const [objective, setObjective] = useState("");
	const [steps, setSteps] = useState<StepRow[]>([]);
	const [editing, setEditing] = useState<Editing | null>(null);
	const changeTarget = useRolePlanChangeStore((state) => state.target);
	const clearChange = useRolePlanChangeStore((state) => state.clear);
	const [limits, setLimits] = useState<RolePlanLimitsInput>({ ...ROLE_PLAN_DEFAULT_LIMITS });
	const [preview, setPreview] = useState<RolePlanPreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const [proposed, setProposed] = useState(false);
	const active = useRef<RolePlanPreview | null>(null);
	const editingRef = useRef(false);
	editingRef.current = editing !== null;
	const generation = useRef(0);
	const draftTouched = useRef(false);
	function invalidate() {
		generation.current++;
		if (active.current) void bridge?.cancelPreview(active.current.id);
		active.current = null;
		setPreview(null);
	}
	function resetDraft() {
		invalidate();
		setTitle(""); setDescription(""); setSteps([]); setLimits({ ...ROLE_PLAN_DEFAULT_LIMITS }); setEditing(null); setBusy(false); setProposed(false); draftTouched.current = false;
		setMode("roles"); setHandoverRole(""); setObjective("");
	}
	useEffect(() => () => { generation.current++; if (active.current) void bridge?.cancelPreview(active.current.id); active.current = null; }, [bridge]);
	useEffect(() => bridge?.onResult(({ key, result }: { key: string; result: RolePlanConfirmResult }) => {
		if (!active.current || key !== active.current.id) return;
		active.current = null;
		setPreview(null);
		setBusy(false);
		if (result.ok) {
			const changed = editingRef.current;
			resetDraft(); setMessage(t(changed ? "multica.rolePlans.changed" : "multica.rolePlans.confirmed"));
		} else setMessage(failure(result.code));
	}), [bridge]);
	useEffect(() => {
		if (!changeTarget || !bridge || changeTarget.projectId !== projectId || changeTarget.sessionId !== sessionId) return;
		clearChange();
		resetDraft(); setMessage(""); setOpen(true);
		draftTouched.current = true;
		const version = generation.current;
		setBusy(true);
		bridge.changeDraft(projectId, sessionId, changeTarget.planId).then((result) => {
			if (generation.current !== version) return;
			setBusy(false);
			if (!result.ok) { setMessage(failure(result.code)); return; }
			const { draft } = result;
			setEditing({ planId: draft.planId, basedOn: draft.basedOn, title: draft.title, replaces: {} });
			setLimits({ ...draft.limits });
			setRoles(draft.roles);
			setSteps(draft.steps.map((s) => ({ ...s })));
		}, () => { if (generation.current === version) { setBusy(false); setMessage(t("multica.rolePlans.previewFailed")); } });
	}, [changeTarget, bridge, projectId, sessionId]);
	useEffect(() => {
		if (!preview) return;
		const timer = setTimeout(() => { invalidate(); setMessage(failure("confirmation_required")); }, Math.max(0, preview.expiresAt - Date.now()));
		return () => clearTimeout(timer);
	}, [preview]);
	useEffect(() => {
		if (!open || !bridge) return;
		let cancelled = false;
		bridge.roles(projectId).then((result) => {
			if (cancelled) return;
			if (result.ok) { setRoles(result.roles); setRolesError(""); } else setRolesError(result.code);
		}, () => { if (!cancelled) setRolesError("journal_unavailable"); });
		return () => { cancelled = true; };
	}, [open, bridge, projectId]);
	// An agent's pending proposal only prefills an empty draft; the human still previews and confirms it here.
	useEffect(() => {
		if (!open || !bridge) return;
		const controller = new AbortController();
		apiClient.GET("/api/v1/sessions/{sessionId}/multica-role-plans", { params: { path: { sessionId } }, signal: controller.signal }).then(({ data }) => {
			const proposal = data?.proposal;
			if (controller.signal.aborted || !proposal || draftTouched.current || editingRef.current) return;
			setTitle(proposal.title); setDescription(proposal.description ?? ""); setLimits({ ...proposal.limits });
			setSteps(proposal.steps.map((step) => ({ id: step.id, stage: step.stage, role: step.role, title: step.title, brief: step.brief })));
			setProposed(true);
		}, () => undefined);
		return () => controller.abort();
	}, [open, bridge, sessionId]);
	function edit(next: () => void) { draftTouched.current = true; invalidate(); setMessage(""); next(); }
	function updateStep(id: string, patch: Partial<RolePlanStepDraft>) {
		edit(() => setSteps((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row))));
	}
	function addStep() {
		edit(() => setSteps((rows) => [...rows, { id: nextStepId(rows), stage: rows.at(-1)?.stage ?? 1, role: roles[0]?.role ?? "", title: "", brief: "" }]));
	}
	function removeStep(id: string) {
		edit(() => {
			setSteps((rows) => rows.filter((row) => row.id !== id).map((row) => (editing?.replaces[row.id] === id ? { ...row, replaceable: true } : row)));
			setEditing((current) => (current ? { ...current, replaces: Object.fromEntries(Object.entries(current.replaces).filter(([, to]) => to !== id)) } : current));
		});
	}
	// A failed or cancelled step gets a new step in its place; the original stays as it ended.
	function replaceStep(row: StepRow) {
		const id = nextStepId(steps);
		const replacement: StepRow = { id, stage: row.stage, role: row.role, title: t("multica.rolePlans.replacementTitle", { title: row.title }), brief: row.brief };
		edit(() => {
			setSteps((rows) => rows.flatMap((r) => (r.id === row.id ? [{ ...r, replaceable: false }, replacement] : [r])));
			setEditing((current) => (current ? { ...current, replaces: { ...current.replaces, [row.id]: id } } : current));
		});
	}
	async function buildPreview() {
		invalidate();
		const version = generation.current;
		setBusy(true); setMessage("");
		try {
			const drafted = steps.map(({ id, stage, role, title: stepTitle, brief }) => ({ id, stage, role, title: stepTitle, brief }));
			const result: RolePlanPreviewResult = editing
				? await bridge!.previewChange({ planId: editing.planId, basedOn: editing.basedOn, steps: drafted, limits, replaces: editing.replaces })
				// A hand-over is one step whose issue is the plan's own issue, assigned to the Chief of Staff.
				: await bridge!.preview(handover
					? { projectId, sessionId, title, description: "", steps: [{ id: "handover", stage: 1, role: chiefRole, title, brief: objective }], limits, mode: "handover" }
					: { projectId, sessionId, title, description, steps: drafted, limits });
			if (generation.current !== version) { if (result.ok) void bridge?.cancelPreview(result.preview.id); return; }
			if (result.ok) { active.current = result.preview; setPreview(result.preview); } else setMessage(failure(result.code));
		} catch { setMessage(t("multica.rolePlans.previewFailed")); }
		finally { if (generation.current === version) setBusy(false); }
	}
	const chiefRoles = roles.filter((role) => role.chiefOfStaff);
	const handover = mode === "handover" && !editing;
	const chiefRole = chiefRoles.some((role) => role.role === handoverRole) ? handoverRole : chiefRoles[0]?.role ?? "";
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
					{proposed ? <p role="status" className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">{t("multica.rolePlans.proposed")}</p> : null}
					{rolesError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{failure(rolesError)}</p> : null}
					<section className="grid gap-3" aria-label={editing ? t("multica.rolePlans.changeSection", { title: editing.title }) : t("multica.rolePlans.newPlan")}>
						{editing ? <p className="text-sm">{t("multica.rolePlans.changeSection", { title: editing.title })}</p> : <>
							<Label className="grid gap-1">{t("multica.rolePlans.modeLabel")}
								<Select value={mode} onValueChange={(value) => edit(() => setMode(value === "handover" ? "handover" : "roles"))} disabled={busy}>
									<SelectTrigger aria-label={t("multica.rolePlans.modeLabel")}><SelectValue /></SelectTrigger>
									<SelectContent position="popper" side="bottom" align="start" sideOffset={4}>
										<SelectItem value="roles">{t("multica.rolePlans.modeRoles")}</SelectItem>
										<SelectItem value="handover">{t("multica.rolePlans.modeHandover")}</SelectItem>
									</SelectContent>
								</Select>
							</Label>
							<Label className="grid gap-1">{t(handover ? "multica.rolePlans.handover.title" : "multica.rolePlans.planTitle")}<Input value={title} disabled={busy} onChange={(event) => { const value = event.target.value; edit(() => setTitle(value)); }} /></Label>
						</>}
						{handover ? <>
							<p className="text-xs text-muted-foreground">{t("multica.rolePlans.handover.hint")}</p>
							<Label className="grid gap-1">{t("multica.rolePlans.handover.objective")}<Textarea value={objective} disabled={busy} onChange={(event) => { const value = event.target.value; edit(() => setObjective(value)); }} /></Label>
							<Label className="grid gap-1">{t("multica.rolePlans.handover.chief")}
								<Select value={chiefRole} onValueChange={(role) => edit(() => setHandoverRole(role))} disabled={busy || chiefRoles.length === 0}>
									<SelectTrigger aria-label={t("multica.rolePlans.handover.chief")}><SelectValue placeholder={t("multica.rolePlans.chooseRole")} /></SelectTrigger>
									<SelectContent position="popper" side="bottom" align="start" sideOffset={4}>
										{chiefRoles.map((role) => <SelectItem key={role.role} value={role.role}>{t("multica.rolePlans.roleOption", { role: role.role, target: role.targetLabel })}</SelectItem>)}
									</SelectContent>
								</Select>
							</Label>
							{chiefRoles.length === 0 ? <p role="status" className="text-xs text-muted-foreground">{t("multica.rolePlans.handover.noChief")}</p> : null}
						</> : <>
						{editing ? null : <Label className="grid gap-1">{t("multica.rolePlans.planDescription")}<Textarea value={description} disabled={busy} onChange={(event) => { const value = event.target.value; edit(() => setDescription(value)); }} /></Label>}
						{roles.length === 0 ? <p role="status" className="text-xs text-muted-foreground">{t("multica.rolePlans.noRoles")}</p> : null}
						{steps.map((row, n) => <fieldset key={row.id} className="grid gap-2 rounded-md border border-border p-3" aria-label={t("multica.rolePlans.stepLabel", { number: n + 1 })}>
							<div className="flex items-center gap-2">
								<span className="font-mono text-caption text-muted-foreground">{row.id}</span>
								{row.locked && row.state && STEP_STATE_LABELS[row.state] ? <Badge>{t(STEP_STATE_LABELS[row.state])}</Badge> : null}
								{row.identifier ? <span className="text-caption text-muted-foreground">{row.identifier}</span> : null}
							</div>
							{row.locked ? <p className="text-xs text-muted-foreground">{t("multica.rolePlans.stepSummary", { stage: row.stage, title: row.title, role: row.role, target: row.targetLabel ?? "" })}</p> : <>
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
							{row.replaceable ? <Button variant="outline" size="sm" className="justify-self-start" disabled={busy} onClick={() => replaceStep(row)}>{t("multica.rolePlans.replaceStep")}</Button> : null}
						</fieldset>)}
						<Button variant="outline" size="sm" className="justify-self-start" disabled={busy || roles.length === 0} onClick={addStep}>{t("multica.rolePlans.addStep")}</Button>
						</>}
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
								<div className="flex items-center gap-2">
									<span>{preview.mode === "handover" ? t("multica.rolePlans.handover.summary", { role: step.role, target: step.targetLabel }) : t("multica.rolePlans.stepSummary", { stage: step.stage, title: step.title, role: step.role, target: step.targetLabel })}</span>
									{preview.kind === "amend" ? <Badge variant={step.change === "unchanged" ? "neutral" : "warning"}>{t(CHANGE_LABELS[step.change])}</Badge> : null}
								</div>
								{step.replaces ? <span className="text-xs text-muted-foreground">{t("multica.rolePlans.replaces", { step: step.replaces })}</span> : null}
								<p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{step.brief}</p>
							</li>)}
						</ul>
						<Button data-role-plan-preview-id={preview.id} data-role-plan-preview-hash={preview.hash}>{t(preview.kind === "amend" ? "multica.rolePlans.confirmChange" : preview.mode === "handover" ? "multica.rolePlans.handover.confirm" : "multica.rolePlans.confirm")}</Button>
					</section> : <Button disabled={busy || (handover ? !chiefRole : steps.length === 0)} onClick={() => void buildPreview()}>{busy ? t("multica.rolePlans.preparing") : t("multica.rolePlans.previewAction")}</Button>}
					{message ? <p role="status" className="text-xs text-muted-foreground">{message}</p> : null}
					{editing ? <Button variant="outline" onClick={() => { resetDraft(); setMessage(""); }}>{t("multica.rolePlans.discardChange")}</Button> : null}
					<Button variant="secondary" onClick={() => { resetDraft(); setMessage(""); setOpen(false); }}>{t("multica.rolePlans.cancel")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	</>;
}
