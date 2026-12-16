//go:build !windows

package agentcreds

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func readClaudeRegistryValue(context.Context, string) (claudeRegistryValue, error) {
	return claudeRegistryValue{}, errors.ErrUnsupported
}
