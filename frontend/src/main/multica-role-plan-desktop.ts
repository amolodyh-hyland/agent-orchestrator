// Wires confirmed role plans into the desktop app: the daemon journal, the plan's reads and writes
// over the consented P1 credential, the project role map, the native confirmation flow and a ticker
// that keeps active plans moving. Plans the UI drafts are issue steps or a Chief of Staff hand-over, so delegation steps are refused.

import type { IpcMain, WebContents } from "electron";
import { resolveMulticaServer, validateMulticaServerUrl } from "../shared/multica";
import type { MulticaActionInput } from "../shared/multica-action-log";
import type { MulticaIssueLink } from "../shared/multica-issue-links";
import type { MainProcessDelegationAuthority } from "./multica-delegation-authority";
import type { MulticaCredentials } from "./multica-credentials";
import type { PublicApiBinding } from "./multica-public-api";
import { createRolePlanConfirmationFlow, rolePlanTargetsMatch, type RolePlanConfirmKind, type RolePlanRoleMapping } from "./multica-role-plan-confirmation";
import { registerRolePlanConfirmationIpc } from "./multica-role-plan-confirmation-ipc";
import { createDaemonRolePlanJournal, type RolePlanJournal } from "./multica-role-plan-journal";
import { createMulticaRolePlanReads, type RolePlanConnection } from "./multica-role-plan-reads";
import { createMulticaRolePlanRunner } from "./multica-role-plan-runner";
import type { RolePlanRecord } from "./multica-role-plan";
import type { MulticaWatchConfigStore, WatchServer } from "./multica-watch-config";
import { createMulticaWriteClient } from "./multica-write-client";

const TICK_MS = 15_000;
const LOOKUP_TIMEOUT_MS = 5_000;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The consented connection for a binding, only while its server is still configured at the same API origin. */
export function rolePlanConnection(servers: readonly WatchServer[], binding: Pick<PublicApiBinding, "serverKey" | "origin">): RolePlanConnection | null {
	const watched = servers.find((server) => server.serverKey === binding.serverKey);
	const server = watched ? resolveMulticaServer({ mode: watched.mode, customUrl: watched.customUrl, apiUrl: watched.apiUrl }) : null;
	if (!watched || !server || server.key !== binding.serverKey) return null;
	const origin = validateMulticaServerUrl(server.config.apiUrl);
	if (!origin.ok || origin.origin !== binding.origin) return null;
	return { server, credentialSource: watched.credentialSource, consentGranted: watched.consentGranted };
}

/** The role map in a daemon project response; null when the response has no readable project. */
export function rolePlanRolesOf(body: unknown): RolePlanRoleMapping[] | null {
	const project = isRecord(body) ? body.project : undefined;
	if (!isRecord(project)) return null;
	const config = isRecord(project.config) ? project.config : {};
	const roles = Array.isArray(config.multicaRoles) ? config.multicaRoles : [];
	const text = (value: unknown) => (typeof value === "string" ? value : undefined);
	return roles.filter(isRecord).filter((role) => typeof role.role === "string").map((role) => ({
		role: role.role as string, kind: text(role.kind), serverKey: text(role.serverKey), workspaceId: text(role.workspaceId), targetId: text(role.targetId), name: text(role.name),
	}));
}

/** The journal, reporting each plan that a reserve, save or amend actually wrote. A listener failure never fails the write. */
export function rolePlanJournalWithChanges(journal: RolePlanJournal, onChanged: ((projectId: string, sessionId: string) => void) | undefined): RolePlanJournal {
	if (!onChanged) return journal;
	const written = (saved: RolePlanRecord) => {
		try { onChanged(saved.projectId, saved.sessionId); } catch { /* the panel refetches on its next change */ }
		return saved;
	};
	return {
		get: (planId) => journal.get(planId),
		listActive: () => journal.listActive(),
		reserve: async (record, proof) => written(await journal.reserve(record, proof)),
		save: async (record) => written(await journal.save(record)),
		amend: async (record, proof) => written(await journal.amend(record, proof)),
	};
}

/** The observer link of a hand-over's parent issue, or null while its workspace slug or identifier is unknown. */
export function rolePlanObserverLink(plan: RolePlanRecord, servers: readonly WatchServer[]): (Omit<MulticaIssueLink, "createdAt" | "observer"> & { serverKey: string }) | null {
	const { serverKey, workspaceId } = plan.intent.binding;
	const workspace = servers.find((server) => server.serverKey === serverKey)?.workspaces.find((entry) => entry.workspaceId === workspaceId);
	if (!workspace || !plan.parent.identifier || !plan.parent.issueId) return null;
	return {
		sessionId: plan.sessionId, projectId: plan.projectId, serverKey,
		workspaceSlug: workspace.slug.toLowerCase(), issueIdentifier: plan.parent.identifier.toUpperCase(),
		workspaceId, issueId: plan.parent.issueId,
	};
}

export function registerDesktopRolePlans(options: {
	ipcMain: IpcMain; shellWebContents: WebContents;
	authority: MainProcessDelegationAuthority; credentials: MulticaCredentials;
	watchStore: Pick<MulticaWatchConfigStore, "read">;
	actionLog: { record: (input: MulticaActionInput) => Promise<void> };
	daemonOrigin: () => string | null; daemonFetch: typeof fetch;
	fetch: typeof fetch;
	enabled: () => boolean;
	confirm: (kind: RolePlanConfirmKind, detail: string) => Promise<boolean>;
	/** Called after every journal write, so the session's role run panel can refetch. */
	onChanged?: (projectId: string, sessionId: string) => void;
	/** Records the parent issue of a hand-over as an observer link of its session. */
	addObserverLink?: (link: Omit<MulticaIssueLink, "createdAt" | "observer"> & { serverKey: string }) => Promise<unknown>;
	tickMs?: number;
}) {
	let disposed = false;
	let servers: WatchServer[] = [];
	const enabled = () => !disposed && options.enabled();
	async function refresh() {
		servers = (await options.watchStore.read()).servers;
		return servers;
	}
	async function daemonJSON(path: string): Promise<unknown> {
		const origin = options.daemonOrigin();
		if (!origin) return undefined;
		const response = await options.daemonFetch(`${origin}${path}`, { redirect: "error", signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
		if (!response.ok) return undefined;
		return response.json();
	}
	async function roles(projectId: string) {
		try { return rolePlanRolesOf(await daemonJSON(`/api/v1/projects/${encodeURIComponent(projectId)}`)); } catch { return null; }
	}
	const daemonJournal = createDaemonRolePlanJournal(options.daemonOrigin, options.authority, options.daemonFetch);
	const journal = rolePlanJournalWithChanges(daemonJournal, options.onChanged);
	const reads = createMulticaRolePlanReads({
		connection: async (binding) => rolePlanConnection(await refresh(), binding), credentials: options.credentials, fetch: options.fetch,
	});
	const refused = async (): Promise<never> => { throw new Error("delegation_steps_unsupported"); };
	const runner = createMulticaRolePlanRunner({
		journal, confirmations: options.authority, enabled,
		writeClient: (binding, access) => {
			const connection = rolePlanConnection(servers, binding);
			if (!connection) return null;
			try {
				return createMulticaWriteClient({
					...connection, workspaceId: binding.workspaceId, credentials: options.credentials, actionLog: options.actionLog, fetch: options.fetch,
					actor: access.actor, confirmedTargets: access.confirmedTargets, planIssueIds: access.planIssueIds,
				});
			} catch { return null; }
		},
		observeIssue: reads.observeIssue, listChildren: reads.listChildren, actingMember: reads.actingMember,
		results: { journal: daemonJournal, read: reads.stepResult },
		targetsCurrent: async (projectId, intent, steps) => rolePlanTargetsMatch(await roles(projectId), intent.binding, steps),
		onHandoverParent: async (plan) => {
			const link = rolePlanObserverLink(plan, await refresh());
			return !!link && (await options.addObserverLink?.(link)) === true;
		},
		delegations: { human: { confirmFromUserAction: refused, cancelFromUserAction: refused }, coordinator: { process: refused }, journal: { find: async () => null } },
	});
	const flow = createRolePlanConfirmationFlow({
		runner, journal, enabled, roles,
		sessionProject: async (sessionId) => {
			try {
				const body = await daemonJSON(`/api/v1/sessions/${encodeURIComponent(sessionId)}`);
				const session = isRecord(body) ? body.session : undefined;
				return isRecord(session) && typeof session.projectId === "string" ? session.projectId : null;
			} catch { return null; }
		},
		serverOrigin: async (serverKey) => {
			const watched = (await refresh()).find((server) => server.serverKey === serverKey);
			const server = watched ? resolveMulticaServer({ mode: watched.mode, customUrl: watched.customUrl, apiUrl: watched.apiUrl }) : null;
			const origin = server ? validateMulticaServerUrl(server.config.apiUrl) : null;
			return origin?.ok ? origin.origin : null;
		},
		actingMember: reads.actingMember,
		confirm: options.confirm,
	});
	const ipc = registerRolePlanConfirmationIpc({ ipcMain: options.ipcMain, shellWebContents: options.shellWebContents, flow });

	// The runner itself starts nothing while role runs are off; Stop keeps finishing either way.
	let ticking = false;
	async function tick() {
		if (disposed || ticking || !options.daemonOrigin()) return;
		ticking = true;
		try { await refresh(); await runner.resumeAll(); } catch { /* the next tick retries */ } finally { ticking = false; }
	}
	const timer = setInterval(() => { void tick(); }, options.tickMs ?? TICK_MS);
	timer.unref?.();
	void tick();

	return {
		tick,
		dispose() { disposed = true; clearInterval(timer); ipc.dispose(); },
	};
}
