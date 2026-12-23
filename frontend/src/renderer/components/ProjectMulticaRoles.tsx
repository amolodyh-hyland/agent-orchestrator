import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProjectSettingsSection as SettingsSection } from "@aoagents/product-ui";
import { Plus, Trash2 } from "@/components/app-icons";
import type { components } from "../../api/schema";
import type { MessageKey } from "../i18n/messages";
import { apiErrorException } from "../lib/api-error-exception";
import { apiErrorCode } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { useMulticaAwarenessStore } from "../stores/multica-awareness-store";
import type { AwarenessState } from "../../shared/multica-awareness";
import { SettingsOptionMenu, type SettingsOption } from "./settings/SettingsOptionMenu";
import { SettingsRow } from "./settings/SettingsRow";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Project = components["schemas"]["Project"];
type MulticaRole = components["schemas"]["MulticaRole"];
type TargetKind = "agent" | "squad" | "chief_of_staff";

const BUILT_IN_ROLES: ReadonlyArray<{ role: string; label: MessageKey }> = [
	{ role: "developer", label: "multica.roles.developer" },
	{ role: "tester", label: "multica.roles.tester" },
	{ role: "ux-designer", label: "multica.roles.uxDesigner" },
];
const MAX_MULTICA_ROLES = 20;
const MAX_MULTICA_ROLE_NAME = 60;
const NOT_SET = "";

type Target = { kind: TargetKind; serverKey: string; workspaceId: string; targetId: string; name: string };

const targetValue = (target: Pick<Target, "kind" | "serverKey" | "workspaceId" | "targetId">) => JSON.stringify([target.kind, target.serverKey, target.workspaceId, target.targetId]);

/** Every target the watched Multica workspaces list: the Chief of Staff first, then agents, then squads. */
export function multicaRoleTargets(state: AwarenessState): Target[] {
	const chief: Target[] = [];
	const agents: Target[] = [];
	for (const agent of state.agents) {
		const target = { serverKey: agent.serverKey, workspaceId: agent.workspaceId, targetId: agent.id, name: agent.name };
		if (agent.systemKey === "mika") chief.push({ ...target, kind: "chief_of_staff" });
		else agents.push({ ...target, kind: "agent" });
	}
	const squads = state.squads.map((squad): Target => ({ kind: "squad", serverKey: squad.serverKey, workspaceId: squad.workspaceId, targetId: squad.id, name: squad.name }));
	return [...chief, ...agents, ...squads];
}

/** Sets or clears one role; a built-in role left unset is dropped, a custom role is kept. */
export function withRoleTarget(roles: MulticaRole[], role: string, target: Target | null): MulticaRole[] {
	const next: MulticaRole = target ? { role, kind: target.kind, serverKey: target.serverKey, workspaceId: target.workspaceId, targetId: target.targetId, name: target.name } : { role };
	const builtIn = BUILT_IN_ROLES.some((entry) => entry.role === role);
	const index = roles.findIndex((entry) => entry.role === role);
	if (index < 0) return target ? [...roles, next] : roles;
	if (!target && builtIn) return roles.filter((_, position) => position !== index);
	return roles.map((entry, position) => position === index ? next : entry);
}

export function ProjectMulticaRoles({ project, disabled, onSaved }: { project: Project; disabled: boolean; onSaved: () => void }) {
	const { t } = useTranslation();
	const id = useId();
	const awareness = useMulticaAwarenessStore((store) => store.state);
	const loadAwareness = useMulticaAwarenessStore((store) => store.load);
	const [base, setBase] = useState(project);
	const [newRole, setNewRole] = useState("");
	const [pending, setPending] = useState(false);
	const pendingRef = useRef(false);
	const [error, setError] = useState<string>();
	useEffect(() => { void loadAwareness(); }, [loadAwareness]);
	useEffect(() => {
		if (!pendingRef.current && project.revision > base.revision) setBase(project);
	}, [project, base.revision]);

	const roles = base.config?.multicaRoles ?? [];
	const targets = multicaRoleTargets(awareness);
	const workspaceNames = new Map(awareness.servers.flatMap((server) => server.workspaces.map((workspace) => [`${server.serverKey}\n${workspace.workspaceId}`, workspace.name] as const)));
	const severalWorkspaces = new Set(targets.map((target) => `${target.serverKey}\n${target.workspaceId}`)).size > 1;
	const labelOf = (target: Target) => {
		const name = target.kind === "chief_of_staff" ? t("multica.roles.chiefOfStaff", { name: target.name }) : target.name;
		const workspace = workspaceNames.get(`${target.serverKey}\n${target.workspaceId}`);
		return severalWorkspaces && workspace ? `${name} · ${workspace}` : name;
	};
	const groupOf: Record<TargetKind, string | undefined> = { chief_of_staff: undefined, agent: t("multica.roles.agents"), squad: t("multica.roles.squads") };
	const baseOptions: SettingsOption<string>[] = [
		{ value: NOT_SET, label: t("multica.roles.notSet") },
		...targets.map((target) => ({ value: targetValue(target), label: labelOf(target), group: groupOf[target.kind] })),
	];
	const known = new Set(baseOptions.map((option) => option.value));

	const builtInRows = BUILT_IN_ROLES.map((entry) => ({ role: entry.role, label: t(entry.label), custom: false }));
	const customRows = roles.filter((entry) => !BUILT_IN_ROLES.some((builtIn) => builtIn.role === entry.role)).map((entry) => ({ role: entry.role, label: entry.role, custom: true }));
	const rows = [...builtInRows, ...customRows];
	const trimmed = newRole.trim();
	const duplicate = rows.some((row) => row.role.toLowerCase() === trimmed.toLowerCase() || row.label.toLowerCase() === trimmed.toLowerCase());
	const atCap = BUILT_IN_ROLES.length + customRows.length >= MAX_MULTICA_ROLES;
	const locked = disabled || pending;

	const save = async (next: MulticaRole[]): Promise<boolean> => {
		if (disabled || pendingRef.current) return false;
		pendingRef.current = true;
		setPending(true); setError(undefined);
		try {
			const client = clientForSessionHost();
			const { data, error } = await client.PUT("/api/v1/projects/{id}", { params: { path: { id: base.id } }, body: { displayName: base.name, config: { ...base.config, multicaRoles: next.length ? next : undefined }, expectedRevision: base.revision } });
			if (error) {
				if (apiErrorCode(error) === "PROJECT_REVISION_CONFLICT") {
					const latest = await client.GET("/api/v1/projects/{id}", { params: { path: { id: base.id } } });
					if (latest.error) throw apiErrorException(latest.error);
					if (latest.data?.status !== "ok") throw new Error(t("settings.project.degraded"));
					setBase(latest.data.project as Project);
					setError(t("multica.roles.conflict"));
					return false;
				}
				throw apiErrorException(error);
			}
			if (!data) throw new Error(t("settings.project.saveFailed"));
			setBase(data.project);
			onSaved();
			return true;
		} catch (error) { setError(error instanceof Error ? error.message : String(error)); return false; }
		finally { pendingRef.current = false; setPending(false); }
	};
	const pick = (role: string, value: string) => {
		const target = value === NOT_SET ? null : targets.find((candidate) => targetValue(candidate) === value) ?? null;
		if (value !== NOT_SET && !target) return;
		void save(withRoleTarget(roles, role, target));
	};
	const add = async () => {
		if (!trimmed || duplicate || atCap || trimmed.length > MAX_MULTICA_ROLE_NAME) return;
		if (await save([...roles, { role: trimmed }])) setNewRole("");
	};

	return <SettingsSection title={t("multica.roles.title")} grouped>
		<p className="settings-content-row text-control text-muted-foreground">{t("multica.roles.description")}</p>
		{rows.map((row) => {
			const stored = roles.find((entry) => entry.role === row.role);
			const value = stored?.kind ? targetValue({ kind: stored.kind as TargetKind, serverKey: stored.serverKey ?? "", workspaceId: stored.workspaceId ?? "", targetId: stored.targetId ?? "" }) : NOT_SET;
			const options = known.has(value) ? baseOptions : [baseOptions[0], { value, label: t("multica.roles.unavailable", { name: stored?.name || stored?.targetId || "" }) }, ...baseOptions.slice(1)];
			return <SettingsRow key={row.role} label={row.label}>
				<div className="flex min-w-0 items-center gap-1">
					<SettingsOptionMenu aria-label={t("multica.roles.targetFor", { role: row.label })} value={value} options={options} disabled={locked} onChange={(next) => pick(row.role, next)} />
					{row.custom ? <Button type="button" size="icon-sm" variant="destructive-ghost" aria-label={t("multica.roles.remove", { role: row.label })} title={t("multica.roles.remove", { role: row.label })} disabled={locked} onClick={() => void save(roles.filter((entry) => entry.role !== row.role))}><Trash2 aria-hidden="true" className="size-icon-md" /></Button> : null}
				</div>
			</SettingsRow>;
		})}
		<SettingsRow label={t("multica.roles.addLabel")}>
			<div className="flex min-w-0 items-center gap-1">
				<Input id={`${id}-role`} aria-label={t("multica.roles.addLabel")} className="min-w-0" value={newRole} maxLength={MAX_MULTICA_ROLE_NAME} autoComplete="off" disabled={locked || atCap} placeholder={t("multica.roles.addPlaceholder")} aria-invalid={duplicate || undefined} onChange={(event) => setNewRole(event.target.value)} onKeyDown={(event) => { if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return; event.preventDefault(); void add(); }} />
				<Button type="button" size="icon-sm" variant="quiet" aria-label={t("multica.roles.add")} title={t("multica.roles.add")} disabled={locked || atCap || !trimmed || duplicate} onClick={() => void add()}><Plus aria-hidden="true" className="size-icon-md" /></Button>
			</div>
		</SettingsRow>
		{targets.length === 0 ? <p className="settings-content-row text-control text-muted-foreground">{t("multica.roles.empty")}</p> : null}
		{targets.length > 0 && !targets.some((target) => target.kind === "chief_of_staff") ? <p className="settings-content-row text-control text-muted-foreground">{t("multica.roles.mikaHint")}</p> : null}
		{duplicate ? <p role="alert" className="settings-content-row text-control text-destructive">{t("multica.roles.duplicate")}</p> : null}
		{error ? <p role="alert" className="settings-content-row text-control text-destructive">{error}</p> : null}
	</SettingsSection>;
}
