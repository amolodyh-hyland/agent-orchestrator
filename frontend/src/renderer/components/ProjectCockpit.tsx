import { ChevronRight, LayoutDashboard, Loader2, RefreshCw } from "@/components/app-icons";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { RunMonitoring, runMonitoringQuery } from "./RunMonitoring";
import { RunTimelineSection } from "./FactoryRunDialog";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { getSessionStatusDotView, getSessionStatusView } from "../lib/session-presentation";
import { cn } from "../lib/utils";
import { apiClient } from "../lib/api-client";
import { useFactoryControlsStore } from "../stores/factory-controls-store";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog";
import { Pressable } from "./ui/pressable";

export const COCKPIT_SELECTION_KEY = "ao.cockpit.project-ids";
const STALE_AFTER_MS = 15 * 60 * 1000;

function savedSelection(): string[] {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(COCKPIT_SELECTION_KEY) ?? "[]");
		return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];
	} catch {
		return [];
	}
}

export function ProjectCockpit() {
	const { t } = useTranslation();
	const workspaceQuery = useWorkspaceQuery({ includeCloud: false });
	const [selected, setSelected] = useState(savedSelection);
	const [now, setNow] = useState(Date.now);
	const factoryControls = useFactoryControlsStore((state) => state.enabled);
	const projects = (workspaceQuery.data ?? []).filter((project) => project.id !== STANDALONE_WORKSPACE_ID && !project.hostId);
	const visible = selected.map((id) => ({ id, project: projects.find((project) => project.id === id) }));
	const reports = useQueries({
		queries: visible.map(({ id, project }) => ({
			queryKey: ["cockpit-reports", id],
			enabled: Boolean(project) && !workspaceQuery.isError,
			queryFn: async ({ signal }: { signal: AbortSignal }) => {
				const { data, error } = await apiClient.GET("/api/v1/reports", { params: { query: { projectId: id } }, signal });
				if (error) throw error;
				return (data?.reports ?? []).filter((report) => report.projectId === id);
			},
			staleTime: 15_000,
		})),
	});

	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);

	function select(next: string[]) {
		setSelected(next);
		try { localStorage.setItem(COCKPIT_SELECTION_KEY, JSON.stringify(next)); } catch {}
	}

	function timestamp(value?: string | number) {
		const time = value === undefined ? NaN : new Date(value).getTime();
		if (!Number.isFinite(time) || time <= 0) return t("cockpit.unknownTime");
		return t("cockpit.timestamp", { time: new Date(time).toLocaleString(), age: Math.max(0, Math.floor((now - time) / 60_000)) });
	}

	const fetching = workspaceQuery.isFetching || reports.some((query) => query.isFetching);

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar
				lead={<PageTopbarTitle as="h1" icon={<LayoutDashboard className="size-icon-sm" aria-hidden="true" />}>{t("cockpit.title")}</PageTopbarTitle>}
				actions={<Button type="button" variant="quiet" size="icon-sm" aria-label={t("cockpit.refresh")} title={t("cockpit.refresh")} loading={fetching} disabled={fetching} onClick={() => {
					void workspaceQuery.refetch();
					for (const [index, query] of reports.entries()) if (visible[index].project) void query.refetch();
					setNow(Date.now());
				}}><RefreshCw className="size-icon-sm" aria-hidden="true" /></Button>}
			/>
			<main className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 pt-5 pb-6">
					<p className="px-(--settings-row-inset) text-control text-muted-foreground">{t("cockpit.readOnly")}</p>
					<fieldset className="flex min-w-0 flex-col gap-(--size-settings-section-inner-gap)">
						<legend className="mb-(--size-settings-section-inner-gap) px-(--settings-row-inset) text-sm font-medium leading-5 text-foreground">{t("cockpit.selectProjects")}</legend>
						<div className="settings-grouped-rows flex w-full flex-col">
							{projects.map((project) => <label key={project.id} className="settings-row-bar flex items-center gap-2.5">
								<Checkbox aria-label={`${project.name} ${project.id}`} checked={selected.includes(project.id)} onCheckedChange={(checked) => select(checked === true ? [...selected, project.id] : selected.filter((id) => id !== project.id))} />
								<span className="min-w-0 break-words text-sm text-foreground">{project.name}</span>
								<span className="ml-auto break-all font-mono text-caption text-passive">{project.id}</span>
							</label>)}
							{workspaceQuery.isPending ? <p role="status" className="settings-content-row flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />{t("cockpit.loading")}</p> : null}
						</div>
					</fieldset>
					{workspaceQuery.isError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{t("cockpit.factsError")}</p> : null}
					{!selected.length ? <p className="py-10 text-center text-xs text-muted-foreground">{t("cockpit.empty")}</p> : null}
					{visible.map(({ id, project }, index) => {
						const query = reports[index];
						if (!project) return <section key={id} className="flex flex-col gap-(--size-settings-section-inner-gap)" aria-label={id}>
							<h2 className="break-all px-(--settings-row-inset) font-mono text-sm font-medium leading-5 text-foreground">{id}</h2>
							<div className="settings-grouped-rows flex w-full flex-col">
								<div className="settings-row-bar flex items-center gap-3">
									<p className="min-w-0 flex-1 text-xs text-muted-foreground">{workspaceQuery.isPending ? t("cockpit.loading") : t("cockpit.projectUnavailable")}</p>
									<Button type="button" variant="secondary" size="sm" onClick={() => select(selected.filter((value) => value !== id))}>{t("cockpit.remove")}</Button>
								</div>
							</div>
						</section>;
						const coordinators = project.sessions.filter((session) => session.kind === "orchestrator" && !session.isTerminated);
						const stale = coordinators.some((session) => session.statusReadiness !== "ready" || session.status === "no_signal" || session.status === "exited" || !Number.isFinite(Date.parse(session.updatedAt)) || now - Date.parse(session.updatedAt) > STALE_AFTER_MS);
						return <section key={id} aria-label={project.name} className="flex flex-col gap-4 border-t border-border pt-6">
							<div className="flex flex-col gap-1 px-(--settings-row-inset)">
								<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
									<h2 className="min-w-0 break-words text-subtitle font-medium text-foreground">{project.name}</h2>
									<span className="break-all font-mono text-caption text-passive">{id}</span>
									<div className="ml-auto flex shrink-0 items-center gap-1">
										<Button asChild variant="quiet" size="sm"><Link to="/projects/$projectId" params={{ projectId: id }} search={{ observation: true }} preload={false}>{t("cockpit.projectBoard")}</Link></Button>
										<Button asChild variant="quiet" size="sm"><Link to="/outer" search={{ auditProjectId: id }} preload={false}>{t("outer.projectAudit")}</Link></Button>
									</div>
								</div>
								<p className="text-xs tabular-nums text-muted-foreground">{t("cockpit.observed", { timestamp: timestamp(workspaceQuery.dataUpdatedAt) })}</p>
							</div>
							{!coordinators.length ? <p className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">{t("cockpit.missingCoordinator")}</p> : stale ? <p className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">{t("cockpit.staleCoordinator")}</p> : null}
							{coordinators.length > 1 ? <p className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">{t("cockpit.multipleCoordinators")}</p> : null}
							<div className="flex flex-col gap-(--size-settings-section-inner-gap)">
								<h3 className="px-(--settings-row-inset) text-sm font-medium leading-5 text-foreground">{t("cockpit.sessions")}</h3>
								{!project.sessions.length ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("cockpit.noSessions")}</p> : <ul className="settings-grouped-rows flex w-full flex-col">
									{project.sessions.map((session) => {
										const known = !session.isTerminated && session.statusReadiness === "ready";
										const dot = known ? getSessionStatusDotView(session, t) : { className: "bg-passive", breathe: false };
										return <li key={session.id} className="settings-row-bar flex items-start gap-2.5">
											<span aria-hidden="true" className={cn("mt-1.5 size-2 shrink-0 rounded-full", dot.className, dot.breathe && "animate-pulse motion-reduce:animate-none")} />
											<div className="flex min-w-0 flex-1 flex-col gap-0.5">
												<p className="break-words text-sm leading-5 text-foreground">{session.title} <span className="break-all font-mono text-caption text-passive">{session.id}</span></p>
												<p className="text-xs text-muted-foreground">{session.kind === "orchestrator" ? t("cockpit.coordinator") : t("cockpit.worker")} · {session.isTerminated ? t("cockpit.archived") : session.statusReadiness !== "ready" ? t("cockpit.unknownState") : t("cockpit.observedState", { state: getSessionStatusView(session.status, t).label })}</p>
												<p className="text-xs tabular-nums text-muted-foreground">{t("cockpit.sourceUpdated", { timestamp: timestamp(session.updatedAt) })}</p>
											</div>
										</li>;
									})}
								</ul>}
							</div>
							{factoryControls ? <LatestRun projectId={id} /> : null}
							<RunMonitoring projectId={id} />
							<div className="flex flex-col gap-(--size-settings-section-inner-gap)">
								<div className="flex flex-col gap-0.5 px-(--settings-row-inset)">
									<h3 className="text-sm font-medium leading-5 text-foreground">{t("cockpit.reports")}</h3>
									<p className="text-control text-muted-foreground">{t("cockpit.claimsOnly")}</p>
								</div>
								{query.isPending ? <p role="status" className="flex items-center gap-2 px-(--settings-row-inset) text-xs text-muted-foreground"><Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />{t("cockpit.loading")}</p> : null}
								{query.isError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{t("cockpit.reportsError")}</p> : null}
								{query.data ? <>
									<p className="px-(--settings-row-inset) text-xs tabular-nums text-muted-foreground">{t("cockpit.observed", { timestamp: timestamp(query.dataUpdatedAt) })}</p>
									{!query.data.length ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("cockpit.noReports")}</p> : <ul className="settings-grouped-rows flex w-full flex-col">
										{[...query.data].reverse().map((report) => <ReportRow key={report.id} report={report} timestamp={timestamp(report.createdAt)} />)}
									</ul>}
								</> : null}
							</div>
						</section>;
					})}
					<p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("factoryMonitor.receiptHelp", { defaultValue: "Native receipts appear on linked runs. Recorded or queued feedback does not prove native acceptance or completion." })}</p>
				</div>
			</main>
		</div>
	);
}

function ReportRow({ report, timestamp }: { report: components["schemas"]["ReportResponse"]; timestamp: string }) {
	const { t } = useTranslation();
	return <li className="settings-row-bar flex flex-col items-start gap-1">
		<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
			<p className="text-sm leading-5 text-foreground">{t("cockpit.reportedState", { state: report.state || t("cockpit.unknownState") })}</p>
			<p className="break-all font-mono text-caption text-passive">{report.id} · {report.sessionId}</p>
		</div>
		{report.note ? <p className="whitespace-pre-wrap break-words text-sm text-foreground">{report.note}</p> : null}
		{report.message ? <p className="whitespace-pre-wrap break-words text-sm text-foreground">{report.message}</p> : null}
		{report.outputs?.map((output, index) => <p key={index} className="break-all text-xs text-muted-foreground">{output.label} <span className="font-mono">{output.reference}</span></p>)}
		<p className="text-xs tabular-nums text-muted-foreground">{t("cockpit.recorded", { timestamp })}</p>
	</li>;
}

type FactoryRun = components["schemas"]["FactoryRun"];
type AttentionState = "needed" | "acknowledged" | "clear" | "unobserved" | "unmonitored" | "unavailable";
const ATTENTION_BADGE = { needed: "warning", acknowledged: "outline", clear: "success", unobserved: "neutral", unmonitored: "neutral", unavailable: "neutral" } as const;

function latestRun(runs: FactoryRun[]): FactoryRun | undefined {
	const time = (run: FactoryRun) => {
		const value = Date.parse(run.createdAt);
		return Number.isFinite(value) ? value : 0;
	};
	return runs.reduce<FactoryRun | undefined>(
		(latest, run) => !latest || time(run) > time(latest) || (time(run) === time(latest) && run.id > latest.id) ? run : latest,
		undefined,
	);
}

function LatestRun({ projectId }: { projectId: string }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const runs = useQuery({
		queryKey: ["cockpit-latest-run", projectId],
		queryFn: async ({ signal }) => {
			const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
			const { data, error } = await apiClient.GET("/api/v1/runs", { params: { query: { projectId } }, signal: bounded });
			if (error) throw error;
			return latestRun((data?.runs ?? []).filter((run) => run.projectId === projectId)) ?? null;
		},
		refetchInterval: 30_000,
	});
	const monitoring = useQuery(runMonitoringQuery(projectId));
	const run = runs.data;
	const row = run ? monitoring.data?.find((candidate) => candidate.runId === run.id) : undefined;
	const attention: AttentionState | undefined = monitoring.isError ? "unavailable"
		: !monitoring.data ? undefined
		: !row ? "unmonitored"
		: row.attention ? (row.attention.acknowledgedAt ? "acknowledged" : "needed")
		: row.freshness === "unobserved" ? "unobserved"
		: "clear";
	const stage = (value: string) => {
		switch (value) {
			case "design": return t("factoryRun.timelineDesign");
			case "implementation": return t("factoryRun.timelineImplementation");
			case "review": return t("factoryRun.timelineReview");
			case "handoff": return t("factoryRun.timelineHandoff");
			default: return value;
		}
	};
	const attentionLabel = (state: AttentionState) => {
		switch (state) {
			case "needed": return t("cockpit.attentionNeeded");
			case "acknowledged": return t("cockpit.attentionAcknowledged");
			case "clear": return t("cockpit.attentionClear");
			case "unobserved": return t("cockpit.attentionUnobserved");
			case "unmonitored": return t("cockpit.attentionUnmonitored");
			default: return t("cockpit.attentionUnavailable");
		}
	};
	return <section aria-label={t("cockpit.latestRun")} className="flex flex-col gap-(--size-settings-section-inner-gap)">
		<h3 className="px-(--settings-row-inset) text-sm font-medium leading-5 text-foreground">{t("cockpit.latestRun")}</h3>
		{runs.isPending ? <p role="status" className="flex items-center gap-2 px-(--settings-row-inset) text-xs text-muted-foreground">
			<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
			{t("cockpit.loading")}
		</p> : null}
		{runs.isError ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{t("cockpit.latestRunError")}</p> : null}
		{runs.data === null ? <p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("cockpit.noRuns")}</p> : null}
		{run ? <div className="settings-grouped-rows flex w-full flex-col">
			<Pressable
				aria-haspopup="dialog"
				className="settings-row-bar flex w-full items-center gap-3 text-left transition-colors duration-(--duration-fast) hover:bg-(--color-bg-settings-row-hover) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
				onClick={() => setOpen(true)}
			>
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="break-words text-sm leading-5 text-foreground">{stage(run.stage)} <span className="break-all font-mono text-caption text-passive">{run.id}</span></span>
					{row?.attention ? <span className={cn("break-all font-mono text-caption", attention === "needed" ? "text-warning" : "text-muted-foreground")}>{row.attention.condition}</span> : null}
				</span>
				{attention ? <Badge variant={ATTENTION_BADGE[attention]}>{attentionLabel(attention)}</Badge> : null}
				<ChevronRight className="size-icon-md shrink-0 text-passive" aria-hidden="true" />
			</Pressable>
		</div> : null}
		{run ? <Dialog open={open} onOpenChange={setOpen}>
			<DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{t("cockpit.latestRun")}</DialogTitle>
					<DialogDescription className="break-all font-mono">{run.id}</DialogDescription>
				</DialogHeader>
				<RunTimelineSection projectId={projectId} sessionId={run.sessionId} runId={run.id} recorded={0} />
			</DialogContent>
		</Dialog> : null}
	</section>;
}
