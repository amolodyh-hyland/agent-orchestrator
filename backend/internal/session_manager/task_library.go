package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func (m *Manager) prepareTaskLibrary(ctx context.Context, agent ports.Agent, id domain.SessionID, workspace string, env map[string]string) error {
	selection, ok := m.librarySelectionValue().(ports.TaskLibrarySelection)
	if !ok {
		return nil
	}
	_, snapshot, release, err := selection.AcquireTaskLaunch(ctx, id)
	if err != nil {
		return err
	}
	defer release()
	if snapshot.SnapshotID == "" || len(snapshot.Entries) == 0 || snapshot.Channel != domain.SessionModeTUI {
		return nil
	}
	projector, ok := agent.(ports.TaskLibraryProjector)
	if !ok {
		for _, e := range snapshot.Entries {
			if e.Required {
				return errors.Errorf("library: unsupported_provider")
			}
		}
		return nil
	}
	projection, err := projector.PrepareTaskLibrary(ctx, ports.TaskLibraryConfig{Snapshot: snapshot, WorkspacePath: workspace, Env: env})
	if projection.Cleanup != nil {
		if cleanupErr := projection.Cleanup(); cleanupErr != nil {
			return errors.Errorf("library: cleanup_conflict")
		}
	}
	if err != nil {
		return err
	}
	// Prepared fixture bindings cannot authorize a runtime. A native evidence release is separate.
	for i, e := range snapshot.Entries {
		if e.Required {
			why := "unsupported_provider"
			if i < len(projection.Bindings) {
				why = projection.Bindings[i].ReasonCode
			}
			return errors.Errorf("library: %s", why)
		}
	}
	return nil
}

// FenceLibraryInput blocks input to a TUI session's terminal and returns a release function.
func (m *Manager) FenceLibraryInput(ctx context.Context, id domain.SessionID) (func(), error) {
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil || !found {
		return func() {}, err
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI {
		return func() {}, nil
	}
	m.terminalInputGateMu.Lock()
	gate := m.terminalInputGate
	m.terminalInputGateMu.Unlock()
	if fencer, ok := gate.(interface {
		FenceLibraryInput(context.Context, string) (func(), error)
	}); ok {
		return fencer.FenceLibraryInput(ctx, rec.Metadata.RuntimeHandleID)
	}
	if rec.Metadata.RuntimeHandleID != "" {
		return nil, errors.Errorf("library: runtime_input_fence_unsupported")
	}
	return func() {}, nil
}

// StopLibraryRuntime retires the session's agent runtime so a revoked library stops being served.
func (m *Manager) StopLibraryRuntime(ctx context.Context, id domain.SessionID) error {
	if err := m.beginAgentOperation(ctx, id, agentOperationRetire); err != nil {
		return err
	}
	defer m.endAgentOperation(id, agentOperationRetire)
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil || !found {
		return err
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		return errors.Errorf("library: runtime_stop_unsupported")
	}
	handle := runtimeHandle(rec.Metadata)
	if handle.ID != "" {
		if err := m.runtime.Destroy(ctx, handle); err != nil {
			return errors.Errorf("library: runtime_stop_failed")
		}
	}
	return m.recordTermination(ctx, id, false)
}

func (m *Manager) acquireLibraryRuntimeLaunch(ctx context.Context, id domain.SessionID) (context.Context, func(), error) {
	selection, ok := m.librarySelectionValue().(ports.TaskLibrarySelection)
	if !ok {
		return ctx, func() {}, nil
	}
	leaseCtx, _, release, err := selection.AcquireTaskLaunch(ctx, id)
	if err != nil {
		return ctx, nil, err
	}
	return leaseCtx, release, nil
}
