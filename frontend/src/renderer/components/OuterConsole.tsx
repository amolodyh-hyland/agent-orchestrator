import { Network, RefreshCw } from "@/components/app-icons";
import { FactoryRunDialog } from "./FactoryRunDialog";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOuterView } from "../hooks/useOuter";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { readOuter } from "../lib/outer-read";
import { cn } from "../lib/utils";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { OuterNativeButton } from "./OuterNativeButton";
import { AgentModelField } from "./settings/ProjectAgentRoleControls";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { SettingsRow } from "./settings/SettingsRow";
import { SettingsSection } from "./settings/SettingsSection";
import type { ApprovalMode } from "../types/conversation";

export function OuterConsole() {
	const { t } = useTranslation();
	const { auditProjectId } = useSearch({ strict: false });
	const view = useOuterView();
	const binding = view.data?.binding;
	const workspace = useWorkspaceQuery({ includeCloud: false });
	const availableProjects = (workspace.data ?? []).filter(
		(p) =>
			p.id !== STANDALONE_WORKSPACE_ID &&
			!p.hostId &&
			p.id !== binding?.anchorProjectId
	);
	const projects = [
		...availableProjects.map((p) => ({
			id: p.id,
			name: p.name,
			missing: false,
		})),
		...(binding?.projectIds ?? [])
			.filter((id) => !availableProjects.some((p) => p.id === id))
			.map((id) => ({
				id,
				name: t("outer.projectUnavailable"),
				missing: true,
			})),
	];
	const [ids, setIDs] = useState<string[]>([]);
	const [paused, setPaused] = useState(false);
	const [foreground, setForeground] = useState(true);
	const [model, setModel] = useState("");
	const [effort, setEffort] = useState("");
	const [permissions, setPermissions] = useState<ApprovalMode>("default");
	const [valid, setValid] = useState(true);
	const [status, setStatus] = useState("");
	const [after, setAfter] = useState(0);
	const [selectedRequest, setSelectedRequest] = useState("");
	const [mailboxProject, setMailboxProject] = useState("");
	const [mailboxAfter, setMailboxAfter] = useState(0);
	const mailbox = useQuery({
		queryKey: [
			"outer-mailbox",
			binding?.revision,
			mailboxProject,
			mailboxAfter,
		],
		enabled: Boolean(binding?.projectIds.includes(mailboxProject)),
		refetchOnWindowFocus: false,
		queryFn: () =>
			readOuter({
				projection: "mailbox",
				projectId: mailboxProject,
				after: mailboxAfter,
				limit: 20,
			}),
	});
	useEffect(() => setAfter(0), [auditProjectId]);
	useEffect(() => {
		if (!binding) return;
		setIDs(binding.projectIds);
		setPaused(binding.paused);
		setForeground(binding.foregroundReserve);
	}, [binding?.revision]);
	useEffect(() => {
		const listener = () => {
			void view.refetch();
			void workspace.refetch();
		};
		window.addEventListener("ao:outer-changed", listener);
		return () => window.removeEventListener("ao:outer-changed", listener);
	}, [view.refetch, workspace.refetch]);
	const facts = useQueries({
		queries: (binding?.projectIds ?? []).flatMap((projectId) =>
			(["reports", "sessions", "runs"] as const).map((kind) => ({
				queryKey: ["outer-facts", binding?.revision, projectId, kind],
				queryFn: async () => {
					const data = await readOuter({
						projection: "facts",
						projectId,
						kind,
						limit: 20,
					});
					return data.facts;
				},
				refetchInterval: 30_000,
			}))
		),
	});
	const audit = useQuery({
		queryKey: ["outer-audit", auditProjectId, after],
		enabled: Boolean(binding),
		queryFn: async () => {
			const data = await readOuter({
				projection: "audit",
				after,
				limit: 100,
				...(auditProjectId ? { projectId: auditProjectId } : {}),
			});
			return data.events;
		},
		refetchInterval: 10_000,
	});
	const result = (value: { ok: boolean }) => {
		setStatus(t(value.ok ? "outer.saved" : "outer.actionHeld"));
		void view.refetch();
		if (mailboxProject) void mailbox.refetch();
	};
	const permissionLabels = {
		default: t("settings.project.permissionCodexDefault"),
		"accept-edits": t("settings.project.permissionCodexAcceptEdits"),
		auto: t("settings.project.permissionCodexAuto"),
		"bypass-permissions": t("settings.project.permissionCodexBypass"),
	};
	const sourceTime = (value: string) =>
		new Date(value).getFullYear() > 1970
			? new Date(value).toLocaleString()
			: t("cockpit.unknownTime");
	const rows = "settings-grouped-rows flex w-full flex-col";
	const warning = "rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning";
	const failure = "rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive";
	const meta = "break-all text-xs text-muted-foreground";
	const disclosure = "w-fit text-xs text-muted-foreground hover:text-foreground";
	const source = "mt-1 whitespace-pre-wrap break-all rounded-sm bg-background px-2 py-1.5 font-mono text-caption text-muted-foreground";
	const fetching = view.isFetching || audit.isFetching || facts.some((query) => query.isFetching);
	const factRows = facts.flatMap((query) => (query.isError ? [] : query.data ?? []));
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar
				lead={
					<PageTopbarTitle as="h1" icon={<Network className="size-icon-sm" aria-hidden="true" />}>
						{t("outer.title")}
					</PageTopbarTitle>
				}
				actions={
					<Button
						type="button"
						variant="quiet"
						size="icon-sm"
						aria-label={t("cockpit.refresh")}
						title={t("cockpit.refresh")}
						loading={fetching}
						onClick={() => {
							void view.refetch();
							void audit.refetch();
							for (const fact of facts) void fact.refetch();
						}}
					>
						<RefreshCw className="size-icon-sm" aria-hidden="true" />
					</Button>
				}
			/>
			<main className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 pt-5 pb-6">
					<p className="px-(--settings-row-inset) text-control text-muted-foreground">
						{t("outer.help")}
					</p>
					{view.isError ? (
						<p role="alert" className={failure}>{t("outer.actionHeld")}</p>
					) : null}
					{!binding ? (
						<SettingsSection title={t("outer.setup")} grouped>
							<div className="settings-content-row flex min-w-0 flex-wrap items-center gap-2">
								<AgentModelField
									role="orchestrator"
									agentId="codex"
									projectId=""
									model={model}
									mode=""
									effort={effort}
									onModelChange={setModel}
									onModeChange={() => undefined}
									onEffortChange={setEffort}
									onValidityChange={setValid}
								/>
							</div>
							<SettingsRow label={t("outer.permissions")}>
								<SettingsOptionMenu
									aria-label={t("outer.permissions")}
									value={permissions}
									options={Object.entries(permissionLabels).map(
										([value, label]) => ({ value, label })
									)}
									onChange={(value) =>
										setPermissions(value as ApprovalMode)
									}
								/>
							</SettingsRow>
							<div className="settings-row-bar flex flex-wrap items-center justify-end gap-2">
								<OuterNativeButton
									size="sm"
									disabled={view.isPending || !valid}
									draft={{
										operation: "setup",
										config: { model, effort, permissions },
									}}
									onResult={result}
								>
									{t("outer.setup")}
								</OuterNativeButton>
							</div>
						</SettingsSection>
					) : (
						<>
							<SettingsSection title={t("outer.conversation")} grouped>
								<div className="settings-row-bar flex flex-col items-start gap-1">
									{view.data?.session ? (
										<p className="text-sm leading-5 text-foreground">
											{t("outer.settingsSummary", {
												harness: view.data?.session?.harness,
												model:
													view.data?.session?.settings.model ||
													t("settings.harness.models.default"),
												effort:
													view.data?.session?.settings.reasoningEffort ||
													t("settings.harness.models.default"),
												permissions:
													permissionLabels[
														(view.data?.session?.settings.approvalMode ||
															view.data?.session?.permissions ||
															"default") as ApprovalMode
													],
											})}
										</p>
									) : null}
									<p className="break-all font-mono text-caption text-passive">
										{binding.anchorProjectId} / {binding.sessionId}
									</p>
								</div>
								{binding.historyHeld ? (
									<div className="settings-content-row">
										<p className={warning}>{t("outer.historyHeld")}</p>
									</div>
								) : null}
								<div className="settings-row-bar flex flex-wrap items-center justify-end gap-2">
									{binding.sessionId && !binding.historyHeld ? (
										<OuterNativeButton
											variant="quiet"
											size="sm"
											draft={{
												operation: "control",
												control: {
													action: "session.resume",
													targetId: binding.sessionId,
													body: {},
												},
											}}
											onResult={result}
										>
											{t("outer.resume")}
										</OuterNativeButton>
									) : null}
									{!binding.sessionId ? (
										<OuterNativeButton
											size="sm"
											draft={{ operation: "setup", config: {} }}
											onResult={result}
										>
											{t("outer.setup")}
										</OuterNativeButton>
									) : null}
									{binding.historyHeld ? (
										<OuterNativeButton
											size="sm"
											draft={{ operation: "setup", config: {} }}
											onResult={result}
										>
											{t("outer.fresh")}
										</OuterNativeButton>
									) : binding.sessionId ? (
										<Button asChild variant="secondary" size="sm">
											<Link
												to="/projects/$projectId/sessions/$sessionId"
												params={{
													projectId: binding.anchorProjectId,
													sessionId: binding.sessionId,
												}}
											>
												{t("outer.openChat")}
											</Link>
										</Button>
									) : null}
								</div>
							</SettingsSection>
							<SettingsSection
								title={t("outer.mailbox", { defaultValue: "Coordinator mailbox" })}
								description={t("outer.mailboxInert", {
									defaultValue:
										"Messages and record acknowledgements are inert. Executing delivery requires a separate exact send confirmation.",
								})}
							>
								<div className="flex flex-wrap gap-1 px-(--settings-row-inset)">
									{projects
										.filter((p) => binding.projectIds.includes(p.id))
										.map((p) => (
											<Button
												key={p.id}
												type="button"
												variant="ghost"
												size="sm"
												aria-pressed={mailboxProject === p.id}
												onClick={() => {
													setMailboxAfter(0);
													setMailboxProject(p.id);
												}}
											>
												{p.name}
											</Button>
										))}
								</div>
								{mailbox.isError ? (
									<p role="status" className={warning}>{t("outer.actionHeld")}</p>
								) : null}
								{mailbox.data?.messages.length ? (
									<div className={rows}>
										{mailbox.data.messages.map((m) => (
											<article key={m.id} className="settings-row-bar flex flex-col items-start gap-1">
												<p className={meta}>
													{m.id} · {m.direction} · {m.senderId} →{" "}
													{m.recipientId}
												</p>
												<p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground">
													{m.text}
												</p>
												<details>
													<summary className={disclosure}>
														{t("outer.mailboxSources", { defaultValue: "Source labels" })}
													</summary>
													<pre className={source}>
														{JSON.stringify(m.sources, null, 2)}
													</pre>
												</details>
												<p className="text-xs text-muted-foreground">
													{m.acknowledgedBy
														? `${t("outer.recordAcknowledged", { defaultValue: "Record acknowledged" })}: ${m.acknowledgedBy}`
														: t("outer.recordUnacknowledged", {
																defaultValue: "Record unacknowledged",
															})}
												</p>
											</article>
										))}
									</div>
								) : null}
								{mailboxProject ? (
									<div className="flex justify-end gap-1">
										<Button
											type="button"
											variant="quiet"
											size="sm"
											disabled={mailboxAfter === 0}
											onClick={() => setMailboxAfter(0)}
										>
											{t("outer.firstMailboxPage", { defaultValue: "First page" })}
										</Button>
										<Button
											type="button"
											variant="quiet"
											size="sm"
											disabled={!mailbox.data?.messages.length}
											onClick={() => {
												const last = mailbox.data?.messages.at(-1);
												if (last) setMailboxAfter(last.sequence);
											}}
										>
											{t("outer.nextMailboxPage", { defaultValue: "Next page" })}
										</Button>
									</div>
								) : null}
							</SettingsSection>
							<SettingsSection title={t("outer.scope")} description={t("outer.scopeHelp")} grouped>
								{projects.map((p) => (
									<label key={p.id} className="settings-row-bar flex items-center gap-2.5">
										<Checkbox
											aria-label={`${p.name} ${p.id}`}
											checked={ids.includes(p.id)}
											disabled={p.missing && !ids.includes(p.id)}
											onCheckedChange={(checked) =>
												setIDs(
													checked
														? [...ids, p.id]
														: ids.filter((id) => id !== p.id)
												)
											}
										/>
										<span
											className={cn(
												"min-w-0 break-words text-sm",
												p.missing ? "text-muted-foreground" : "text-foreground"
											)}
										>
											{p.name}
										</span>
										<code className="ml-auto break-all font-mono text-caption text-passive">{p.id}</code>
									</label>
								))}
								<label className="settings-row-bar flex items-center justify-start gap-2.5 text-sm text-foreground">
									<Checkbox
										checked={paused}
										onCheckedChange={(v) => setPaused(v === true)}
									/>
									{t("outer.pause")}
								</label>
								<label className="settings-row-bar flex items-center justify-start gap-2.5 text-sm text-foreground">
									<Checkbox
										checked={foreground}
										onCheckedChange={(v) => setForeground(v === true)}
									/>
									{t("outer.foreground")}
								</label>
								<div className="settings-row-bar flex flex-wrap items-center justify-end gap-2">
									<OuterNativeButton
										size="sm"
										draft={{
											operation: "scope",
											revision: binding.revision,
											projectIds: ids,
											paused,
											foregroundReserve: foreground,
										}}
										onResult={result}
									>
										{t("outer.saveScope")}
									</OuterNativeButton>
								</div>
							</SettingsSection>
							<SettingsSection title={t("outer.facts")}>
								{facts.map((query, index) =>
									query.isError ? (
										<p key={index} className={warning}>{t("outer.sourceHeld")}</p>
									) : null
								)}
								{factRows.length ? (
									<div className={rows}>
										{factRows.map((f) => (
											<article
												key={`${f.source.projectId}:${f.source.kind}:${f.source.id}`}
												className="settings-row-bar flex flex-col items-start gap-1"
											>
												<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
													<p className="min-w-0 break-words text-sm font-medium leading-5 text-foreground">
														{f.source.label} · {f.source.projectId} ·{" "}
														{f.source.kind} · {f.source.id}
													</p>
													<Badge variant="neutral">{f.state}</Badge>
												</div>
												<p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground">
													{f.summary}
												</p>
												<p className={meta}>
													{f.source.digest} · {sourceTime(f.source.sourceAt)}{" "}
													· {sourceTime(f.source.observedAt)} ·{" "}
													{f.source.sources.join(", ")}
													{f.source.unknown ? ` · ${t("outer.unknown")}` : ""}
												</p>
												{f.callerState ? (
													<p className="text-xs text-muted-foreground">
														{t(
															f.callerState === "scoped"
																? "outer.scoped"
																: "outer.rebindNeeded"
														)}
													</p>
												) : null}
											</article>
										))}
									</div>
								) : null}
							</SettingsSection>
							<SettingsSection title={t("outer.plans")}>
								{!view.data?.actionsEnabled ? (
									<p className="px-(--settings-row-inset) text-xs text-muted-foreground">{t("outer.plansDisabled")}</p>
								) : null}
								{view.data?.plans?.length ? (
									<div className={rows}>
										{view.data.plans.map((plan) => (
											<article key={plan.plan.id} className="settings-row-bar flex flex-col items-start gap-1.5">
												<p className={meta}>
													{plan.plan.id} · {plan.plan.actions.length} · {plan.digest}
												</p>
												<p className="whitespace-pre-wrap break-words text-sm leading-5 text-foreground">{plan.plan.request.humanMessage}</p>
												<details>
													<summary className={disclosure}>{t("outer.planManifest")}</summary>
													<pre className={source}>
														{JSON.stringify(plan.plan, null, 2)}
													</pre>
												</details>
												{plan.actions.map((action) => (
													<p key={action.id} className={meta}>
														{action.id} · {action.sessionId} · {action.state}
													</p>
												))}
												{plan.plan.actions
													.filter(
														(a) =>
															a.spec.run &&
															["run.evidence.request", "run.advance.request"].includes(a.spec.operation) &&
															plan.actions.some((r) => r.id === a.id && r.state === "completed")
													)
													.map((a) => (
														<FactoryRunDialog
															key={a.id}
															projectId={a.spec.projectId}
															sessionId={a.spec.sessionId!}
															initialRunId={a.spec.run!.id}
															decisionsOnly
														/>
												))}
												{new Date(plan.approvedAt).getFullYear() < 1971 &&
												new Date(plan.expiresAt).getFullYear() < 1971 ? (
													<div className="flex flex-wrap items-center justify-end gap-2">
														<OuterNativeButton
															size="sm"
															disabled={!view.data?.actionsEnabled || binding.paused || binding.historyHeld}
															draft={{ operation: "plan", planId: plan.plan.id, digest: plan.digest }}
															onResult={result}
														>
															{t("outer.confirmPlan")}
														</OuterNativeButton>
													</div>
												) : null}
											</article>
										))}
									</div>
								) : null}
							</SettingsSection>
							<SettingsSection title={t("outer.receipts")}>
								{view.data?.requests.length ? (
									<div className={rows}>
										{view.data.requests.map((r) => (
											<div key={r.id} className="settings-row-bar flex flex-wrap items-center gap-x-3 gap-y-1">
												<div className="flex min-w-0 flex-1 flex-col gap-0.5">
													<p className="break-all text-xs text-foreground">
														{r.id} · {r.state} · {r.turnId} ·{" "}
														{r.providerTurnId}
													</p>
													<p className={meta}>
														{r.sources
															.map(
																(s) =>
																	`${s.label || s.projectId || t("outer.unknown")} [${s.sources.join(", ")}${
																		s.unknown ? ` · ${t("outer.unknown")}` : ""
																	}]`
															)
															.join("; ")}
													</p>
												</div>
												{(r.state === "ao_queued" || r.state === "held") &&
												r.sessionId === binding.sessionId &&
												!binding.historyHeld &&
												r.turnId ? (
													selectedRequest === r.id ? (
														<OuterNativeButton
															size="sm"
															variant="destructive-ghost"
															draft={{
																operation: "control",
																control: {
																	action: "chat.cancel",
																	targetId: r.sessionId,
																	pendingId: r.turnId,
																	body: {},
																},
															}}
															onResult={result}
														>
															{t("outer.cancelQueued")}
														</OuterNativeButton>
													) : (
														<Button
															type="button"
															size="sm"
															variant="quiet"
															onClick={() => setSelectedRequest(r.id)}
														>
															{t("outer.requestControls")}
														</Button>
													)
												) : null}
											</div>
										))}
									</div>
								) : null}
							</SettingsSection>
							<SettingsSection title={t("outer.capacity")}>
								{view.data?.capacity ? (
									<div className="flex flex-col gap-1 px-(--settings-row-inset)">
										<p className="text-sm leading-5 text-foreground">
											{t("outer.capacitySummary", view.data.capacity)}
										</p>
										<p className="text-xs text-muted-foreground">
											{t("outer.capacityBackground", view.data.capacity)}
										</p>
									</div>
								) : null}
								{view.data?.capacity?.overage ? (
									<p role="status" className={warning}>{t("outer.capacityOverage")}</p>
								) : null}
								{view.data?.capacity && view.data.capacity.unknown > 0 ? (
									<p role="status" className={warning}>{t("outer.capacityUnknown")}</p>
								) : null}
								{view.data?.reservations.length ? (
									<div className={rows}>
										{view.data.reservations.map((r) => (
											<p key={r.requestId} className="settings-row-bar break-all text-xs text-muted-foreground">
												{r.requestId} · {r.sessionId} ·{" "}
												{sourceTime(r.reservedAt)} ·{" "}
												{t(
													r.foreground
														? "outer.foregroundReservation"
														: "outer.backgroundReservation"
												)}
											</p>
										))}
									</div>
								) : null}
							</SettingsSection>
							<SettingsSection title={t("outer.incoming")}>
								{view.data?.incoming.length ? (
									<div className={rows}>
										{view.data.incoming.map((e) => (
											<details key={e.id} className="settings-row-bar flex-col items-start">
												<summary className="break-all text-xs text-muted-foreground hover:text-foreground">
													{e.source.projectId || t("outer.unknown")}{" "}
													· {e.id} · {t("outer.inert")}
													{e.source.unknown ? ` · ${t("outer.unknown")}` : ""}
												</summary>
												<pre className={source}>{e.content}</pre>
											</details>
										))}
									</div>
								) : null}
							</SettingsSection>
							<SettingsSection
								title={t("outer.audit")}
								action={
									<div className="flex items-center gap-1">
										<Button
											type="button"
											size="sm"
											variant="quiet"
											disabled={after === 0}
											onClick={() => setAfter(0)}
										>
											{t("outer.firstEvents")}
										</Button>
										<Button
											type="button"
											size="sm"
											variant="quiet"
											disabled={(audit.data?.length ?? 0) < 100}
											onClick={() =>
												setAfter(audit.data?.at(-1)?.sequence ?? after)
											}
										>
											{t("outer.nextEvents")}
										</Button>
									</div>
								}
							>
								{auditProjectId ? (
									<div className="flex flex-wrap items-center gap-2 px-(--settings-row-inset)">
										<p className="text-xs text-muted-foreground">
											{t("outer.auditProject", {
												project:
													projects.find((p) => p.id === auditProjectId)?.name ??
													t("outer.projectUnavailable"),
												id: auditProjectId,
											})}
										</p>
										<Button asChild variant="quiet" size="xs">
											<Link to="/outer" search={{}} preload={false}>
												{t("outer.auditAll")}
											</Link>
										</Button>
									</div>
								) : null}
								{audit.isError ? (
									<p role="alert" className={failure}>{t("outer.auditError")}</p>
								) : null}
								{audit.data?.length ? (
									<div className={rows}>
										{audit.data.map((e) => (
											<p key={e.id} className="settings-row-bar break-all text-xs tabular-nums text-muted-foreground">
												{e.sequence} · {e.at} · {e.operation} ·{" "}
												{e.state} · {e.requestId} ·{" "}
												{(e.projectIds ?? [e.projectId]).filter(Boolean).join(", ")}{" "}
												· {e.reason}
											</p>
										))}
									</div>
								) : null}
							</SettingsSection>
						</>
					)}
					{status ? <p role="status" className="px-(--settings-row-inset) text-xs text-muted-foreground">{status}</p> : null}
					<p className="px-(--settings-row-inset) text-xs text-muted-foreground">
						{t("outer.limitations")}
					</p>
				</div>
			</main>
		</div>
	);
}
