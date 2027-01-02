import { useFactoryControlsStore } from "../stores/factory-controls-store";
import { CLOUD_PROJECT_KIND, toProjectKind, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { FactoryRunDialog } from "./FactoryRunDialog";
import { MulticaDelegationDialog } from "./MulticaDelegationDialog";
import { MulticaIssueLinkChip } from "./MulticaIssueLinkChip";
import { MulticaRolePlanDialog } from "./MulticaRolePlanDialog";
import { MulticaRoleRunPanel } from "./MulticaRoleRunPanel";

// A local session's Multica and factory actions, shared by a session's tab strip
// and an orchestrator's page so both render them under the same gates.
export function SessionMulticaActions({ session, project, hostId, isOrchestrator }: {
	session?: WorkspaceSession;
	project?: Pick<WorkspaceSummary, "kind">;
	hostId?: string;
	isOrchestrator: boolean;
}) {
	const factoryControlsEnabled = useFactoryControlsStore((state) => state.enabled);
	return (
		<>
{session && !isOrchestrator && !hostId && !session.cloud ? <MulticaIssueLinkChip projectId={session.workspaceId} sessionId={session.id} /> : null}
{factoryControlsEnabled && session && !hostId && !session.cloud && project?.kind !== CLOUD_PROJECT_KIND ? <FactoryRunDialog key={`run-${session.id}`} projectId={session.workspaceId} sessionId={session.id} /> : null}
{factoryControlsEnabled && session && !hostId && !session.cloud && project && toProjectKind(project.kind) ? <MulticaDelegationDialog key={`delegate-${session.id}`} orchestrator={isOrchestrator ? "project" : "task"} projectId={session.workspaceId} taskId={isOrchestrator ? undefined : session.id} title={isOrchestrator ? undefined : session.title} /> : null}
{session && !hostId && !session.cloud && project && toProjectKind(project.kind) ? <MulticaRolePlanDialog key={`role-plan-${session.id}`} projectId={session.workspaceId} sessionId={session.id} /> : null}
{session && !hostId && !session.cloud && project && toProjectKind(project.kind) ? <MulticaRoleRunPanel key={`role-runs-${session.id}`} projectId={session.workspaceId} sessionId={session.id} /> : null}
		</>
	);
}
