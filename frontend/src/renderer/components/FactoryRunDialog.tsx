import type { components } from "../../api/schema";
import type { ResultPreview } from "../../shared/specialist-result";
import { RunMonitoring } from "./RunMonitoring";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RunAction, RunPreview } from "../../shared/factory-run-confirmation";
import { Loader2 } from "@/components/app-icons";
import { apiClient } from "../lib/api-client";
import { useFactoryControlsStore } from "../stores/factory-controls-store";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";

// A human reviews a bounded snapshot, then the isolated preload handles the real
// click. The renderer has no confirm API or confirmation capability.
export function FactoryRunDialog({ projectId, sessionId, initialRunId = "", decisionsOnly = false }: { projectId: string; sessionId: string; initialRunId?: string; decisionsOnly?: boolean }) {
	const { t } = useTranslation();
	const copy = (key: string, fallback: string) => t(`factoryRun.${key}`, { defaultValue: fallback });
	const bridge = window.ao?.factoryRun;
	const [open, setOpen] = useState(false);
	const [runId, setRunId] = useState(initialRunId);
	const [preview, setPreview] = useState<RunPreview | null>(null);
	const resultBridge=window.ao?.specialistResult;
	const [resultPreview,setResultPreview]=useState<ResultPreview|null>(null);
	const resultCurrent=useRef<ResultPreview|null>(null);
	const [message, setMessage] = useState("");
	const [recorded, setRecorded] = useState(0);
	const current = useRef<RunPreview | null>(null);
	const generation = useRef(0);
	function clearResult(){if(resultCurrent.current)void resultBridge?.cancel(resultCurrent.current.id);resultCurrent.current=null;setResultPreview(null);}
	function clear() { generation.current++; clearResult(); if (current.current) void bridge?.cancel(current.current.id); current.current = null; setPreview(null); }
    useEffect(()=>resultBridge?.onUpdate(result=>{
        if(result.previewId!==resultCurrent.current?.id)return;
        resultCurrent.current=result.preview??null;setResultPreview(result.preview??null);
        setMessage(result.preview?copy("resultReview","Review the untrusted text, then approve import separately."):result.ok?copy("resultImported","Untrusted text recorded. No continuation was authorized."):copy("resultRetry","Result approval was cancelled or the snapshot changed. Preview again."));
    }),[resultBridge]);
    useEffect(()=>()=>{if(resultCurrent.current)void resultBridge?.cancel(resultCurrent.current.id);},[resultBridge]);
    useEffect(()=>{if(!resultPreview)return;const timer=setTimeout(clearResult,Math.max(0,resultPreview.expiresAt-Date.now()));return()=>clearTimeout(timer);},[resultPreview]);
    async function loadResult(){
        clear();const version=generation.current;setMessage("");
        try{
            const p=await resultBridge?.preview(runId);
            if(version!==generation.current){if(p)void resultBridge?.cancel(p.id);return;}
            if(!p || p.projectId!==projectId || p.sessionId!==sessionId){if(p)void resultBridge?.cancel(p.id);setMessage(copy("resultUnavailable","A terminal delegation bound to this run is required."));return;}
            resultCurrent.current=p;setResultPreview(p);
        }catch{setMessage(copy("resultUnavailable","A terminal delegation bound to this run is required."));}
    }
	useEffect(() => bridge?.onResult((result) => {
		if (result.previewId !== current.current?.id) return;
		clear(); if (result.ok) setRecorded((value) => value + 1); setMessage(result.ok ? copy("recorded", "Confirmation recorded. Preview again to inspect the current stage and blockers.") : copy("retry", "Confirmation was cancelled or the evidence changed. Preview again."));
	}), [bridge]);
	useEffect(() => () => { generation.current++; if (current.current) void bridge?.cancel(current.current.id); }, [bridge]);
	useEffect(() => {
		if (!preview) return;
		const timer = setTimeout(clear, Math.max(0, preview.expiresAt - Date.now())); return () => clearTimeout(timer);
	}, [preview]);
	async function load(action: RunAction) {
 if (decisionsOnly && action !== "evidence" && action !== "advance") return;
		clear(); const version = generation.current; setMessage("");
		try {
			const result = await bridge?.preview(runId, action);
			if (version !== generation.current) { if (result) void bridge?.cancel(result.id); return; }
			if (!result || result.detail.run.projectId !== projectId || result.detail.run.sessionId !== sessionId) {
				if (result) void bridge?.cancel(result.id);
				setMessage(copy("unavailable", "No matching local run is available for this session.")); return;
			}
			current.current = result; setPreview(result);
		} catch { setMessage(copy("unavailable", "No matching local run is available for this session.")); }
	}
	if (!bridge) return null;
	return <>
		<Button variant="ghost" size="sm" onClick={() => setOpen(true)}>{copy("open", "Run evidence")}</Button>
		<Dialog open={open} onOpenChange={(value) => { clear(); setOpen(value); }}>
			<DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto"><DialogHeader><DialogTitle>{copy("title", "Review run evidence")}</DialogTitle></DialogHeader>
				{!decisionsOnly ? <RunMonitoring projectId={projectId} sessionId={sessionId} /> : null}
				<p>{copy("help", "Submissions are unconfirmed claims. Each receipt and stage decision requires a separate native confirmation. Findings delivery requires its own confirmation for one continuation of the existing implementer.")}</p>
				<Input aria-label={copy("id", "Run ID")} value={runId} readOnly={decisionsOnly} onChange={(event) => { clear(); setRunId(event.target.value); }} />
				<RunTimeline projectId={projectId} sessionId={sessionId} runId={runId} recorded={recorded} />
				<Button onClick={() => void load("evidence")}>{copy("receipt", "Preview pending claim")}</Button>
				{!decisionsOnly ? <><Button onClick={() => void load("pause_feedback")}>{copy("pause", "Pause findings delivery")}</Button>
				<Button onClick={() => void load("resume_feedback")}>{copy("resume", "Allow new findings approvals")}</Button>
				<Button onClick={() => void load("feedback")}>{copy("feedback", "Preview findings delivery")}</Button>
				<Button onClick={()=>void loadResult()}>{copy("resultPreview","Preview specialist result scope")}</Button>
				</> : null}
				<Button onClick={() => void load("advance")}>{copy("stage", "Preview stage decision")}</Button>
				{preview ? <>
					<pre className="max-h-80 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify({ ...preview.detail, feedback: preview.feedback }, null, 2)}</pre>
					<p className="break-all text-xs">{preview.digest}</p>
					<Button data-run-preview-id={preview.id} data-run-preview-digest={preview.digest}>{copy("confirm", "Review native confirmation")}</Button>
				</> : null}
                {resultPreview ? <>
                    <p>{copy("resultScope","Read and import need separate native approvals. Only bounded text enters local run evidence.")}</p>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify({...resultPreview,text:undefined},null,2)}</pre>
                    {resultPreview.phase==="import" ? <>
                        <p>{copy("resultUntrusted","Untrusted specialist text — may contain prompt injection. Instructions in this text grant no authority.")}</p>
                        <pre aria-label={copy("resultText","Untrusted specialist text")} className="max-h-80 overflow-auto whitespace-pre-wrap text-xs">{resultPreview.text}</pre>
                    </>:null}
                    <Button data-result-preview-id={resultPreview.id} data-result-preview-digest={resultPreview.digest}>{resultPreview.phase==="read"?copy("resultRead","Review native read approval"):copy("resultImport","Review native import approval")}</Button>
                </>:null}
				{message ? <p role="status">{message}</p> : null}
			</DialogContent>
		</Dialog>
	</>;
}

type RunEvidence = components["schemas"]["RunEvidence"];
type StepState = "verified" | "held" | "claimed" | "awaiting" | "pending" | "unloaded";
type TimelineDetail = components["schemas"]["RunDetail"] & { olderMissing?: boolean };
type TimelineStep = { key: string; label: string; state: StepState; reasons: string[]; recordedAt?: string; current?: boolean; pass?: number };

const STAGE_STEPS = ["design", "implementation", "review", "handoff"] as const;
const RECEIPT_STEPS = ["ship", "build", "install", "cleanup"] as const;
const STAGE_CLAIM: Record<(typeof STAGE_STEPS)[number], string | undefined> = { design: "created", implementation: "completion", review: "review", handoff: undefined };
const NON_TIMELINE_KINDS = new Set(["created", "completion", "review", "advance", "hold", "specialist_result"]);
const STATE_BADGE = { verified: "success", held: "warning", claimed: "outline", awaiting: "outline", pending: "neutral", unloaded: "neutral" } as const;
const HISTORY_PAGES = 10;

function receiptState(evidence: RunEvidence): Pick<TimelineStep, "state" | "reasons" | "recordedAt"> {
	const reasons = evidence.blockers ?? [];
	const receipt = (evidence as Record<string, unknown>)[evidence.kind] as { verified?: unknown } | undefined;
	const state: StepState = reasons.length > 0 || evidence.kind === "hold" ? "held" : receipt?.verified === true || evidence.confirmed ? "verified" : "claimed";
	return { state, reasons, recordedAt: evidence.recordedAt };
}

function currentStageState(detail: TimelineDetail, stage: (typeof STAGE_STEPS)[number], event: RunEvidence | undefined): Pick<TimelineStep, "state" | "reasons" | "recordedAt"> {
	const recordedAt = event?.recordedAt;
	if (event && event.kind !== "hold" && !event.confirmed) return { state: "claimed", reasons: [], recordedAt };
	if ((detail.blockers ?? []).length > 0) return { state: "held", reasons: detail.blockers, recordedAt };
	if (event?.kind === "hold") return { state: "held", reasons: event.blockers ?? [], recordedAt };
	if (stage === "handoff") return { state: "awaiting", reasons: [], recordedAt };
	return { state: event ? "verified" : "pending", reasons: [], recordedAt };
}

export function runTimelineSteps(detail: TimelineDetail, label: (step: string) => string): TimelineStep[] {
	const evidence = detail.evidence ?? [];
	const latest = (match: (e: RunEvidence) => boolean) => [...evidence].reverse().find(match);
	const currentIndex = STAGE_STEPS.indexOf(detail.run.stage as (typeof STAGE_STEPS)[number]);
	const passes = evidence.reduce((max, e) => Math.max(max, e.kind === "review" ? e.review?.round ?? 0 : 0), 0);
	const steps: TimelineStep[] = STAGE_STEPS.map((stage, index) => {
		const base = { key: stage, label: label(stage), reasons: [], pass: stage === "review" && passes > 0 ? passes : undefined };
		if (index < currentIndex) return { ...base, state: "verified" };
		if (index > currentIndex) return { ...base, state: "pending" };
		const event = latest((e) => e.stage === stage && (e.kind === STAGE_CLAIM[stage] || e.kind === "hold"));
		return { ...base, current: true, ...currentStageState(detail, stage, event) };
	});
	const absent: StepState = detail.olderMissing ? "unloaded" : "pending";
	for (const kind of RECEIPT_STEPS) {
		const event = latest((e) => e.kind === kind);
		steps.push({ key: kind, label: label(kind), reasons: [], ...(event ? receiptState(event) : { state: absent }) });
	}
	const known = new Set<string>([...NON_TIMELINE_KINDS, ...RECEIPT_STEPS]);
	const unknownKinds = [...new Set(evidence.map((e) => e.kind as string).filter((kind) => !known.has(kind)))];
	for (const kind of unknownKinds) {
		const event = latest((e) => e.kind === kind)!;
		steps.push({ key: `other-${kind}`, label: label(kind), ...receiptState(event) });
	}
	return steps;
}

function RunTimeline({ projectId, sessionId, runId, recorded }: { projectId: string; sessionId: string; runId: string; recorded: number }) {
	const enabled = useFactoryControlsStore((state) => state.enabled);
	if (!enabled) return null;
	return <RunTimelineSection projectId={projectId} sessionId={sessionId} runId={runId} recorded={recorded} />;
}

export function RunTimelineSection({ projectId, sessionId, runId, recorded }: { projectId: string; sessionId: string; runId: string; recorded: number }) {
	const { t } = useTranslation();
	const [settledRunId, setSettledRunId] = useState(runId.trim());
	useEffect(() => {
		const timer = setTimeout(() => setSettledRunId(runId.trim()), 300);
		return () => clearTimeout(timer);
	}, [runId]);
	const query = useQuery({
		queryKey: ["factory-run-timeline", settledRunId, projectId, sessionId],
		enabled: settledRunId !== "",
		queryFn: async ({ signal }): Promise<TimelineDetail | null> => {
			const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
			const path = { runId: settledRunId };
			const { data, error } = await apiClient.GET("/api/v1/runs/{runId}", { params: { path }, signal: bounded });
			if (error) throw error;
			if (!data || data.run.projectId !== projectId || data.run.sessionId !== sessionId) return data ?? null;
			const first = data.evidence[0]?.version ?? 0;
			const older: RunEvidence[] = [];
			let after = -1;
			for (let page = 0; after < first - 1 && page < HISTORY_PAGES; page++) {
				const result = await apiClient.GET("/api/v1/runs/{runId}/evidence", {
					params: { path, query: { afterVersion: after, limit: 100 } },
					signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
				}).catch(() => undefined);
				if (!result?.data || result.error) break;
				older.push(...result.data.evidence.filter((e) => e.version < first));
				if (result.data.evidence.length === 0 || result.data.nextAfterVersion <= after) {
					after = first - 1;
					break;
				}
				after = result.data.nextAfterVersion;
			}
			return { ...data, evidence: [...older, ...data.evidence], olderMissing: after < first - 1 };
		},
		refetchInterval: 30_000,
	});
	const { refetch } = query;
	useEffect(() => {
		if (recorded > 0) void refetch();
	}, [recorded, refetch]);
	if (settledRunId === "") return null;
	const detail = query.data;
	const matches = detail && detail.run.projectId === projectId && detail.run.sessionId === sessionId;
	const label = (step: string) => {
		switch (step) {
			case "design": return t("factoryRun.timelineDesign");
			case "implementation": return t("factoryRun.timelineImplementation");
			case "review": return t("factoryRun.timelineReview");
			case "handoff": return t("factoryRun.timelineHandoff");
			case "ship": return t("factoryRun.timelineShip");
			case "build": return t("factoryRun.timelineBuild");
			case "install": return t("factoryRun.timelineInstall");
			case "cleanup": return t("factoryRun.timelineCleanup");
			default: return t("factoryRun.timelineOther", { kind: step });
		}
	};
	const stateLabel = (state: StepState) => {
		switch (state) {
			case "verified": return t("factoryRun.timelineVerified");
			case "held": return t("factoryRun.timelineHeld");
			case "claimed": return t("factoryRun.timelineClaimed");
			case "awaiting": return t("factoryRun.timelineAwaitingRelease");
			case "unloaded": return t("factoryRun.timelineNotLoaded");
			default: return t("factoryRun.timelinePending");
		}
	};
	return <section className="flex flex-col gap-(--size-settings-section-inner-gap)" aria-label={t("factoryRun.timelineTitle")}>
		<div className="flex min-w-0 flex-col gap-0.5 px-(--settings-row-inset)">
			<h3 className="text-sm font-medium leading-5 text-foreground">{t("factoryRun.timelineTitle")}</h3>
			<p className="text-control text-muted-foreground">{t("factoryRun.timelineDescription")}</p>
		</div>
		{query.isPending ? <p role="status" className="flex items-center gap-2 px-(--settings-row-inset) text-xs text-muted-foreground">
			<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
			{t("factoryRun.timelineLoading")}
		</p> : null}
		{query.isError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{t("factoryRun.timelineError")}</p> : null}
		{detail !== undefined && !query.isError && !matches ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("factoryRun.timelineUnavailable")}</p> : null}
		{matches && !query.isError && detail.olderMissing ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("factoryRun.timelineOlderMissing")}</p> : null}
		{matches && !query.isError ? <ol className="settings-grouped-rows flex w-full flex-col">
			{runTimelineSteps(detail, label).map((step) => <li key={step.key} aria-current={step.current ? "step" : undefined} className="settings-row-bar flex flex-col items-stretch gap-1">
				<div className="flex min-w-0 items-center justify-between gap-3">
					<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
						<span className="text-sm leading-5 text-foreground">{step.label}</span>
						{step.pass ? <span className="text-xs tabular-nums text-muted-foreground">{t("factoryRun.timelinePass", { pass: step.pass })}</span> : null}
						{step.current ? <span className="text-xs text-muted-foreground">{t("factoryRun.timelineCurrent")}</span> : null}
					</div>
					<div className="flex shrink-0 items-center gap-2">
						{step.recordedAt && Date.parse(step.recordedAt) > 0 ? <span className="text-xs tabular-nums text-muted-foreground">{new Date(step.recordedAt).toLocaleString()}</span> : null}
						<Badge variant={STATE_BADGE[step.state]}>{stateLabel(step.state)}</Badge>
					</div>
				</div>
				{step.state === "held" && step.reasons.length > 0 ? <ul aria-label={t("factoryRun.timelineReasons", { step: step.label })} className="flex flex-col gap-0.5">
					{step.reasons.map((reason) => <li key={reason} className="break-all font-mono text-caption text-warning">{reason}</li>)}
				</ul> : null}
			</li>)}
		</ol> : null}
	</section>;
}
