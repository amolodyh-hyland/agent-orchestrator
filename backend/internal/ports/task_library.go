package ports

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// TaskLibraryConfig is the input to projecting a library snapshot into a workspace.
type TaskLibraryConfig struct {
	Snapshot      domain.LibrarySnapshot
	WorkspacePath string
	Env           map[string]string
}

// TaskLibraryBinding records where one library entry was projected and with what status.
type TaskLibraryBinding struct {
	EntryID     string
	ContentHash string
	NativeName  string
	NativePath  string
	Status      string
	ReasonCode  string
}

// TaskLibraryProjection is the result of a projection: its bindings, rules text and cleanup.
type TaskLibraryProjection struct {
	Bindings []TaskLibraryBinding
	Rules    string
	Cleanup  func() error
}

// TaskLibraryProjector projects a library snapshot into a provider's native layout.
type TaskLibraryProjector interface {
	PrepareTaskLibrary(context.Context, TaskLibraryConfig) (TaskLibraryProjection, error)
}

// TaskLibrarySelection leases the library snapshot a task launch uses.
type TaskLibrarySelection interface {
	AcquireTaskLaunch(context.Context, domain.SessionID) (context.Context, domain.LibrarySnapshot, func(), error)
}

// TaskLibraryLifecycle fences input to, and stops, a session's library runtime when access is revoked.
type TaskLibraryLifecycle interface {
	FenceLibraryInput(context.Context, domain.SessionID) (func(), error)
	StopLibraryRuntime(context.Context, domain.SessionID) error
}

// TaskLibraryCapabilities describes what a provider adapter can do with task libraries.
type TaskLibraryCapabilities struct {
	ProviderID            string
	ProviderVersion       string
	AdapterID             string
	AdapterVersion        string
	Surface               string
	CanList               bool
	CanMaterialize        bool
	CanBindExactEntry     bool
	CanInvoke             bool
	CanReloadSameSnapshot bool
	RequiresRepository    bool
	SupportedKinds        []string
	SupportedFormats      []string
	Status                string
	ReasonCode            string
}
